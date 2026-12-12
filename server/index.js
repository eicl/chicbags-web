import "dotenv/config";
import { createHmac, randomInt, randomBytes } from "crypto";
import express from "express";
import cors from "cors";
import multer from "multer";
import cookieParser from "cookie-parser";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import ExcelJS from "exceljs";
import { mkdir, readFile } from "fs/promises";
import { existsSync } from "fs";
import sharp from "sharp";
import path from "path";
import { fileURLToPath } from "url";
import { pool, initSchema, getOrCreateBrandId, ensureCategoryExists, ensureDistrictExists } from "./db.js";
import {
  sendCustomerRegistrationWhatsApp, sendCustomerAccountWhatsApp, sendOrderRegistrationWhatsApp, sendOrderStatusWhatsApp,
  sendMobileVerificationPin, sendPasswordResetWhatsApp, buildOrderStatusMessage,
} from "./whatsapp.js";
import { lookupDni } from "./migo.js";
import {
  loadCertificate as loadSunatCertificate,
  documentTypeCode,
  documentTypeLabel,
  computeIgvBreakdown,
  buildBoletaXml,
  signXml,
  buildZip,
  sendBillToSunat,
  parseSendBillResponse,
  classifyCdrStatus,
  buildBoletaQrText,
  buildBoletaQrPng,
  buildBoletaPdf,
} from "./sunat.js";
import { isDriveConfigured, uploadPdfToDrive } from "./googleDrive.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Las imágenes viven dentro del frontend (carpeta public/) para que Vite
// las sirva directamente en desarrollo; el backend solo guarda el nombre
// de archivo y las sirve él mismo cuando corre en producción.
const IMAGES_DIR = path.join(__dirname, "..", "public", "product-images");
const DIST_DIR = path.join(__dirname, "..", "dist");
await mkdir(IMAGES_DIR, { recursive: true });
// Miniaturas livianas de las fotos de producto, solo para la vista previa
// Open Graph (og:image) — WhatsApp falla en mostrar la foto cuando el
// archivo pesa mucho (las fotos de producto reales suben sin comprimir,
// pensadas para verse nítidas en la web, no para el límite que le gusta a
// WhatsApp). Se generan una sola vez por archivo y quedan cacheadas en
// disco (el nombre de archivo ya es único por subida, así que nunca hace
// falta invalidar el caché).
// Sin punto inicial a propósito: res.sendFile/express.static usan el
// paquete "send", que por defecto ignora (404) cualquier ruta con un
// segmento que empiece con punto (dotfiles: "ignore") — un directorio
// ".og-cache" nunca se hubiera podido servir.
const OG_IMAGES_DIR = path.join(IMAGES_DIR, "og-cache");
await mkdir(OG_IMAGES_DIR, { recursive: true });

await initSchema();

const isProd = process.env.NODE_ENV === "production";
const COOKIE_NAME = "nc_admin_token";
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.warn(
    "⚠️  JWT_SECRET no está configurado. Define esa variable de entorno " +
      "(en .env localmente, o en las env vars de Render en producción)."
  );
}

// Crea el usuario admin la primera vez que arranca el servidor, si todavía
// no existe ningún usuario en la base de datos. Las credenciales salen de
// variables de entorno, nunca quedan escritas en el código.
const bootstrapAdminUser = async () => {
  const { rows } = await pool.query("SELECT 1 FROM users LIMIT 1");
  if (rows.length > 0) return;
  const username = process.env.ADMIN_USERNAME || "admin";
  const password = process.env.ADMIN_PASSWORD || "admin123";
  if (!process.env.ADMIN_PASSWORD) {
    console.warn(`⚠️  Usando contraseña de admin por defecto ("${password}"). Define ADMIN_PASSWORD.`);
  }
  const passwordHash = await bcrypt.hash(password, 10);
  await pool.query("INSERT INTO users (username, password_hash) VALUES ($1, $2)", [username, passwordHash]);
  console.log(`Usuario admin "${username}" creado.`);
};
await bootstrapAdminUser();

const app = express();
// Render termina TLS por delante de la app y reenvía por HTTP interno con
// X-Forwarded-Proto: https — sin esto, req.protocol siempre da "http" (aunque
// el sitio real sea https), rompiendo cualquier URL absoluta armada con él
// (ej. og:image/og:url más abajo: WhatsApp descarta imágenes que no sean
// HTTPS, así que la vista previa se quedaba sin foto).
app.set("trust proxy", 1);
app.use(cors());
app.use(express.json());
// El IPN de Izipay llega como application/x-www-form-urlencoded, no JSON.
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use("/product-images", express.static(IMAGES_DIR));

// Versión reducida (max 1000px de ancho, JPEG) de una foto de producto,
// pensada solo para og:image — ver el comentario de OG_IMAGES_DIR arriba.
// path.basename evita que el parámetro escape del directorio de imágenes.
app.get("/product-images/og/:filename", async (req, res) => {
  const filename = path.basename(req.params.filename);
  const sourcePath = path.join(IMAGES_DIR, filename);
  if (!existsSync(sourcePath)) {
    return res.status(404).end();
  }
  const cachePath = path.join(OG_IMAGES_DIR, `${filename}.jpg`);
  if (!existsSync(cachePath)) {
    try {
      await sharp(sourcePath)
        .rotate() // respeta la orientación EXIF de fotos tomadas con celular
        .resize({ width: 1000, withoutEnlargement: true })
        .jpeg({ quality: 72 })
        .toFile(cachePath);
    } catch (err) {
      console.error("No se pudo generar la miniatura og:image:", err);
      return res.status(500).end();
    }
  }
  res.set("Content-Type", "image/jpeg");
  res.set("Cache-Control", "public, max-age=31536000, immutable");
  res.sendFile(cachePath);
});

const signToken = (username) => jwt.sign({ sub: username }, JWT_SECRET, { expiresIn: "7d" });

const requireAuth = (req, res, next) => {
  const token = req.cookies[COOKIE_NAME];
  if (!token) return res.status(401).json({ error: "No autorizado" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Sesión inválida o expirada" });
  }
};

// A diferencia del stock, el costo es información comercial sensible
// (revela el margen exacto), así que nunca debe llegar a un visitante no
// autenticado aunque use el mismo endpoint público de productos.
const isAuthenticated = (req) => {
  const token = req.cookies[COOKIE_NAME];
  if (!token) return false;
  try {
    jwt.verify(token, JWT_SECRET);
    return true;
  } catch {
    return false;
  }
};

const setAuthCookie = (res, token) => {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isProd,
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
};

app.post("/api/auth/login", async (req, res) => {
  const { username, password } = req.body;
  const { rows } = await pool.query("SELECT username, password_hash FROM users WHERE username = $1", [username]);
  const user = rows[0];
  const valid = user && (await bcrypt.compare(password || "", user.password_hash));
  if (!valid) return res.status(401).json({ error: "Usuario o contraseña incorrectos" });
  setAuthCookie(res, signToken(user.username));
  res.json({ username: user.username });
});

app.post("/api/auth/logout", (req, res) => {
  res.clearCookie(COOKIE_NAME);
  res.status(204).end();
});

app.get("/api/auth/me", requireAuth, (req, res) => {
  res.json({ username: req.user.sub });
});

// Sesión de CLIENTE (para iniciar sesión en la tienda y dejar valoraciones):
// va en una cookie separada de la de admin, así un mismo navegador puede
// tener las dos sesiones a la vez sin pisarse.
const CUSTOMER_COOKIE_NAME = "nc_customer_token";

const signCustomerToken = (customerId) => jwt.sign({ sub: String(customerId) }, JWT_SECRET, { expiresIn: "30d" });

const setCustomerAuthCookie = (res, token) => {
  res.cookie(CUSTOMER_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isProd,
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });
};

const requireCustomerAuth = (req, res, next) => {
  const token = req.cookies[CUSTOMER_COOKIE_NAME];
  if (!token) return res.status(401).json({ error: "Inicia sesión para continuar" });
  try {
    req.customerId = Number(jwt.verify(token, JWT_SECRET).sub);
    next();
  } catch {
    res.status(401).json({ error: "Sesión inválida o expirada" });
  }
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, IMAGES_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith("image/")) return cb(new Error("Solo se permiten imágenes"));
    cb(null, true);
  },
});

app.post("/api/upload", requireAuth, upload.single("image"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No se recibió ninguna imagen" });
  res.json({ filename: req.file.filename });
});

// Sin requireAuth: el registro de pagos también se hace desde el link
// público de registro de pedido, así que la captura del pago debe poder
// subirse sin sesión de admin.
app.post("/api/upload-payment-proof", upload.single("image"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No se recibió ninguna imagen" });
  res.json({ filename: req.file.filename });
});

const uploadVideo = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith("video/")) return cb(new Error("Solo se permiten videos"));
    cb(null, true);
  },
});

app.post("/api/upload-video", requireAuth, uploadVideo.single("video"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No se recibió ningún video" });
  res.json({ filename: req.file.filename });
});

// Recibos del Registro de Compras: a diferencia de las demás subidas, acá
// además de fotos se permite PDF (muchos comprobantes electrónicos llegan
// así), así que necesita su propio filtro en vez de reusar `upload`.
const uploadReceipt = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith("image/") && file.mimetype !== "application/pdf") {
      return cb(new Error("Solo se permiten imágenes o PDF"));
    }
    cb(null, true);
  },
});

app.post("/api/upload-receipt", requireAuth, uploadReceipt.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No se recibió ningún archivo" });
  res.json({ filename: req.file.filename });
});

const PRODUCTS_SELECT = `
  SELECT p.*, b.name AS brand
  FROM products p
  LEFT JOIN brands b ON b.id = p.brand_id
`;

const mapProduct = (row, includeCost) => ({
  id: row.id,
  name: row.name,
  price: Number(row.price),
  categories: row.categories,
  description: row.description,
  image: row.image,
  colors: row.colors,
  code: row.code,
  brand: row.brand,
  photos: row.photos,
  videos: row.videos,
  extraDescription: row.extra_description,
  sortOrder: row.sort_order,
  visible: row.visible,
  ...(includeCost ? { cost: row.cost === null ? null : Number(row.cost) } : {}),
});

const MAX_PHOTOS = 5;
const MAX_VIDEOS = 2;

const validateMedia = (photos, videos) => {
  if (Array.isArray(photos) && photos.length > MAX_PHOTOS) {
    return `Máximo ${MAX_PHOTOS} fotos por producto`;
  }
  if (Array.isArray(videos) && videos.length > MAX_VIDEOS) {
    return `Máximo ${MAX_VIDEOS} videos por producto`;
  }
  return null;
};

// Un nombre de color con espacio al inicio o al final es indistinguible a
// simple vista del correcto, pero rompe la comparación exacta que se usa
// para mover stock al cambiar de color/agregar/eliminar un ítem (ver
// PUT /api/orders/:orderId/items/:itemId y afines) — mejor no dejar que
// entre al catálogo.
const validateColors = (colors) => {
  if (!Array.isArray(colors)) return null;
  const withPadding = colors.find((c) => typeof c?.name === "string" && c.name !== c.name.trim());
  if (withPadding) {
    return `El color "${withPadding.name}" tiene un espacio en blanco al inicio o al final del nombre`;
  }
  return null;
};

// Sin sesión de admin solo se listan los productos visibles (catálogo
// público); con sesión se listan todos, para poder gestionar los ocultos
// desde el panel y seguir vendiéndolos a mano en un pedido.
app.get("/api/products", async (req, res) => {
  const isAdmin = isAuthenticated(req);
  const query = isAdmin
    ? `${PRODUCTS_SELECT} ORDER BY p.sort_order, p.id`
    : `${PRODUCTS_SELECT} WHERE p.visible = true ORDER BY p.sort_order, p.id`;
  const { rows } = await pool.query(query);
  res.json(rows.map((row) => mapProduct(row, isAdmin)));
});

app.get("/api/categories", async (req, res) => {
  const { rows } = await pool.query("SELECT id, name FROM categories ORDER BY name");
  res.json(rows);
});

app.post("/api/categories", requireAuth, async (req, res) => {
  const name = (req.body.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "El nombre es obligatorio" });
  const { rows: existing } = await pool.query("SELECT id FROM categories WHERE lower(name) = lower($1)", [name]);
  if (existing.length > 0) return res.status(409).json({ error: "Ya existe una categoría con ese nombre" });
  const { rows } = await pool.query("INSERT INTO categories (name) VALUES ($1) RETURNING id, name", [name]);
  res.status(201).json(rows[0]);
});

app.put("/api/categories/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const name = (req.body.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "El nombre es obligatorio" });
  const { rows: existing } = await pool.query("SELECT id, name FROM categories WHERE lower(name) = lower($1) AND id != $2", [name, id]);
  if (existing.length > 0) return res.status(409).json({ error: "Ya existe una categoría con ese nombre" });
  const { rows: current } = await pool.query("SELECT name FROM categories WHERE id = $1", [id]);
  if (current.length === 0) return res.status(404).json({ error: "Categoría no encontrada" });
  // Un array jsonb "contiene" un escalar cuando ese escalar es uno de sus
  // elementos, así que @> con to_jsonb($2) alcanza para el filtro.
  await pool.query(
    `UPDATE products SET categories = (
       SELECT jsonb_agg(CASE WHEN value = $2 THEN $1 ELSE value END)
       FROM jsonb_array_elements_text(categories) AS value
     ) WHERE categories @> to_jsonb($2::text)`,
    [name, current[0].name]
  );
  const { rows } = await pool.query("UPDATE categories SET name = $1 WHERE id = $2 RETURNING id, name", [name, id]);
  res.json(rows[0]);
});

app.delete("/api/categories/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { rows: current } = await pool.query("SELECT name FROM categories WHERE id = $1", [id]);
  if (current.length === 0) return res.status(404).json({ error: "Categoría no encontrada" });
  const { rows: inUse } = await pool.query(
    "SELECT COUNT(*)::int AS count FROM products WHERE categories @> to_jsonb($1::text)",
    [current[0].name]
  );
  if (inUse[0].count > 0) {
    return res.status(409).json({ error: "No puedes eliminar una categoría que está en uso por productos" });
  }
  await pool.query("DELETE FROM categories WHERE id = $1", [id]);
  res.status(204).end();
});

// Los distritos son propios de cada provincia (no hay una lista oficial
// cargada), así que siempre se filtran/gestionan con ?province=.
app.get("/api/districts", async (req, res) => {
  const province = (req.query.province ?? "").toString();
  if (!province) return res.json([]);
  const { rows } = await pool.query("SELECT id, name FROM districts WHERE province = $1 ORDER BY name", [province]);
  res.json(rows);
});

app.post("/api/districts", requireAuth, async (req, res) => {
  const province = (req.body.province ?? "").trim();
  const name = (req.body.name ?? "").trim();
  if (!province) return res.status(400).json({ error: "La provincia es obligatoria" });
  if (!name) return res.status(400).json({ error: "El nombre es obligatorio" });
  const { rows: existing } = await pool.query(
    "SELECT id FROM districts WHERE province = $1 AND lower(name) = lower($2)",
    [province, name]
  );
  if (existing.length > 0) return res.status(409).json({ error: "Ya existe ese distrito en esa provincia" });
  const { rows } = await pool.query(
    "INSERT INTO districts (province, name) VALUES ($1, $2) RETURNING id, name",
    [province, name]
  );
  res.status(201).json(rows[0]);
});

app.put("/api/districts/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const name = (req.body.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "El nombre es obligatorio" });
  const { rows: current } = await pool.query("SELECT province, name FROM districts WHERE id = $1", [id]);
  if (current.length === 0) return res.status(404).json({ error: "Distrito no encontrado" });
  const { rows: existing } = await pool.query(
    "SELECT id FROM districts WHERE province = $1 AND lower(name) = lower($2) AND id != $3",
    [current[0].province, name, id]
  );
  if (existing.length > 0) return res.status(409).json({ error: "Ya existe ese distrito en esa provincia" });
  await pool.query(
    "UPDATE customers SET district = $1 WHERE province = $2 AND district = $3",
    [name, current[0].province, current[0].name]
  );
  const { rows } = await pool.query("UPDATE districts SET name = $1 WHERE id = $2 RETURNING id, name", [name, id]);
  res.json(rows[0]);
});

app.delete("/api/districts/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { rows: current } = await pool.query("SELECT province, name FROM districts WHERE id = $1", [id]);
  if (current.length === 0) return res.status(404).json({ error: "Distrito no encontrado" });
  const { rows: inUse } = await pool.query(
    "SELECT COUNT(*)::int AS count FROM customers WHERE province = $1 AND district = $2",
    [current[0].province, current[0].name]
  );
  if (inUse[0].count > 0) {
    return res.status(409).json({ error: "No puedes eliminar un distrito que está en uso por clientes" });
  }
  await pool.query("DELETE FROM districts WHERE id = $1", [id]);
  res.status(204).end();
});

// Sedes de courriers (ej. Shalom). Público: solo las activas, para el
// AgencyPicker del registro de clientes. El mantenimiento CRUD (incluye
// las desactivadas) está en /api/agencies/admin.
app.get("/api/agencies", async (req, res) => {
  const provider = (req.query.provider ?? "").toString();
  if (!provider) return res.json([]);
  const { rows } = await pool.query(
    "SELECT id, provider, name, department, province, district, address, reference, phone, schedule, active FROM agencies WHERE provider = $1 AND active = true ORDER BY district, name",
    [provider]
  );
  res.json(rows);
});

app.get("/api/agencies/admin", requireAuth, async (req, res) => {
  const provider = (req.query.provider ?? "").toString();
  if (!provider) return res.json([]);
  const { rows } = await pool.query(
    "SELECT id, provider, name, department, province, district, address, reference, phone, schedule, active FROM agencies WHERE provider = $1 ORDER BY district, name",
    [provider]
  );
  res.json(rows);
});

app.post("/api/agencies", requireAuth, async (req, res) => {
  const { provider, name, department, province, district, address, reference, phone, schedule } = req.body;
  if (!(provider ?? "").trim()) return res.status(400).json({ error: "El proveedor es obligatorio" });
  if (!(name ?? "").trim()) return res.status(400).json({ error: "El nombre es obligatorio" });
  if (!(district ?? "").trim()) return res.status(400).json({ error: "El distrito es obligatorio" });
  try {
    const { rows } = await pool.query(
      `INSERT INTO agencies (provider, name, department, province, district, address, reference, phone, schedule)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, provider, name, department, province, district, address, reference, phone, schedule, active`,
      [provider.trim(), name.trim(), (department ?? "").trim(), (province ?? "").trim(), district.trim(), (address ?? "").trim(), (reference ?? "").trim(), (phone ?? "").trim(), (schedule ?? "").trim()]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "Ya existe esa sede en ese distrito" });
    throw err;
  }
});

app.put("/api/agencies/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { rows: current } = await pool.query("SELECT * FROM agencies WHERE id = $1", [id]);
  if (current.length === 0) return res.status(404).json({ error: "Sede no encontrada" });
  const existing = current[0];
  const name = req.body.name !== undefined ? req.body.name.trim() : existing.name;
  const department = req.body.department !== undefined ? req.body.department.trim() : existing.department;
  const province = req.body.province !== undefined ? req.body.province.trim() : existing.province;
  const district = req.body.district !== undefined ? req.body.district.trim() : existing.district;
  const address = req.body.address !== undefined ? req.body.address.trim() : existing.address;
  const reference = req.body.reference !== undefined ? req.body.reference.trim() : existing.reference;
  const phone = req.body.phone !== undefined ? req.body.phone.trim() : existing.phone;
  const schedule = req.body.schedule !== undefined ? req.body.schedule.trim() : existing.schedule;
  const active = req.body.active !== undefined ? !!req.body.active : existing.active;
  if (!name) return res.status(400).json({ error: "El nombre es obligatorio" });
  if (!district) return res.status(400).json({ error: "El distrito es obligatorio" });
  try {
    const { rows } = await pool.query(
      `UPDATE agencies SET name = $1, department = $2, province = $3, district = $4, address = $5, reference = $6, phone = $7, schedule = $8, active = $9
       WHERE id = $10
       RETURNING id, provider, name, department, province, district, address, reference, phone, schedule, active`,
      [name, department, province, district, address, reference, phone, schedule, active, id]
    );
    res.json(rows[0]);
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "Ya existe esa sede en ese distrito" });
    throw err;
  }
});

app.get("/api/brands", async (req, res) => {
  const { rows } = await pool.query("SELECT id, name FROM brands ORDER BY name");
  res.json(rows);
});

app.post("/api/brands", requireAuth, async (req, res) => {
  const name = (req.body.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "El nombre es obligatorio" });
  const { rows: existing } = await pool.query("SELECT id FROM brands WHERE lower(name) = lower($1)", [name]);
  if (existing.length > 0) return res.status(409).json({ error: "Ya existe una marca con ese nombre" });
  const { rows } = await pool.query("INSERT INTO brands (name) VALUES ($1) RETURNING id, name", [name]);
  res.status(201).json(rows[0]);
});

app.put("/api/brands/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const name = (req.body.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "El nombre es obligatorio" });
  const { rows: existing } = await pool.query("SELECT id FROM brands WHERE lower(name) = lower($1) AND id != $2", [name, id]);
  if (existing.length > 0) return res.status(409).json({ error: "Ya existe una marca con ese nombre" });
  const { rows } = await pool.query("UPDATE brands SET name = $1 WHERE id = $2 RETURNING id, name", [name, id]);
  if (rows.length === 0) return res.status(404).json({ error: "Marca no encontrada" });
  res.json(rows[0]);
});

app.delete("/api/brands/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  await pool.query("UPDATE products SET brand_id = NULL WHERE brand_id = $1", [id]);
  const { rowCount } = await pool.query("DELETE FROM brands WHERE id = $1", [id]);
  if (rowCount === 0) return res.status(404).json({ error: "Marca no encontrada" });
  res.status(204).end();
});

// Ubicaciones físicas de almacén (Admin > Ubicaciones) — lista plana global,
// mismo patrón que brands. Se asignan a un pedido al pasarlo a "Separado en
// almacén" (ver PUT /api/orders/:id/warehouse-location más abajo).
app.get("/api/warehouse-locations", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT id, name FROM warehouse_locations ORDER BY name");
  res.json(rows);
});

app.post("/api/warehouse-locations", requireAuth, async (req, res) => {
  const name = (req.body.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "El nombre es obligatorio" });
  const { rows: existing } = await pool.query("SELECT id FROM warehouse_locations WHERE lower(name) = lower($1)", [name]);
  if (existing.length > 0) return res.status(409).json({ error: "Ya existe una ubicación con ese nombre" });
  const { rows } = await pool.query("INSERT INTO warehouse_locations (name) VALUES ($1) RETURNING id, name", [name]);
  res.status(201).json(rows[0]);
});

app.put("/api/warehouse-locations/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const name = (req.body.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "El nombre es obligatorio" });
  const { rows: current } = await pool.query("SELECT name FROM warehouse_locations WHERE id = $1", [id]);
  if (current.length === 0) return res.status(404).json({ error: "Ubicación no encontrada" });
  const { rows: existing } = await pool.query(
    "SELECT id FROM warehouse_locations WHERE lower(name) = lower($1) AND id != $2",
    [name, id]
  );
  if (existing.length > 0) return res.status(409).json({ error: "Ya existe una ubicación con ese nombre" });
  await pool.query("UPDATE orders SET warehouse_location = $1 WHERE warehouse_location = $2", [name, current[0].name]);
  const { rows } = await pool.query("UPDATE warehouse_locations SET name = $1 WHERE id = $2 RETURNING id, name", [name, id]);
  res.json(rows[0]);
});

app.delete("/api/warehouse-locations/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { rows: current } = await pool.query("SELECT name FROM warehouse_locations WHERE id = $1", [id]);
  if (current.length === 0) return res.status(404).json({ error: "Ubicación no encontrada" });
  const { rows: inUse } = await pool.query("SELECT COUNT(*)::int AS count FROM orders WHERE warehouse_location = $1", [current[0].name]);
  if (inUse[0].count > 0) {
    return res.status(409).json({ error: "No puedes eliminar una ubicación que está en uso por pedidos" });
  }
  await pool.query("DELETE FROM warehouse_locations WHERE id = $1", [id]);
  res.status(204).end();
});

// Servicios: mantenimiento aparte de productos, solo código, nombre,
// descripción y precio (sin colores, categorías, marca, stock ni fotos).
const mapService = (row) => ({
  id: row.id,
  code: row.code ?? "",
  name: row.name,
  description: row.description,
  price: Number(row.price),
});

const validateService = ({ name, price }) => {
  if (!name?.trim()) return "El nombre es obligatorio";
  if (typeof price !== "number" || !Number.isFinite(price) || price < 0) return "El precio es inválido";
  return null;
};

app.get("/api/services", async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM services ORDER BY name");
  res.json(rows.map(mapService));
});

app.post("/api/services", requireAuth, async (req, res) => {
  const { code, name, description, price } = req.body;
  const error = validateService({ name, price });
  if (error) return res.status(400).json({ error });
  const { rows } = await pool.query(
    "INSERT INTO services (code, name, description, price) VALUES ($1, $2, $3, $4) RETURNING *",
    [(code ?? "").trim(), name.trim(), (description ?? "").trim(), price]
  );
  res.status(201).json(mapService(rows[0]));
});

app.put("/api/services/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { code, name, description, price } = req.body;
  const error = validateService({ name, price });
  if (error) return res.status(400).json({ error });
  const { rows } = await pool.query(
    "UPDATE services SET code = $1, name = $2, description = $3, price = $4 WHERE id = $5 RETURNING *",
    [(code ?? "").trim(), name.trim(), (description ?? "").trim(), price, id]
  );
  if (rows.length === 0) return res.status(404).json({ error: "Servicio no encontrado" });
  res.json(mapService(rows[0]));
});

app.delete("/api/services/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { rowCount } = await pool.query("DELETE FROM services WHERE id = $1", [id]);
  if (rowCount === 0) return res.status(404).json({ error: "Servicio no encontrado" });
  res.status(204).end();
});

// Registro de Compras (efectos contables): comprobantes de compra con
// proveedor, montos y foto del recibo. Solo accesible con sesión de admin —
// no hay ningún link público para esto.
const PURCHASE_DOCUMENT_TYPES = ["Factura", "Boleta", "Recibo por Honorarios", "Nota de Crédito", "Nota de Débito", "Otro"];

const mapPurchase = (row) => ({
  id: row.id,
  purchaseDate: row.purchase_date,
  documentType: row.document_type,
  documentNumber: row.document_number,
  supplierName: row.supplier_name,
  supplierRuc: row.supplier_ruc,
  description: row.description,
  subtotal: Number(row.subtotal),
  igv: Number(row.igv),
  total: Number(row.total),
  receiptImage: row.receipt_image,
  createdAt: row.created_at,
});

const validatePurchase = ({ purchaseDate, documentType, supplierName, subtotal, igv, total }) => {
  if (!purchaseDate) return "La fecha de compra es obligatoria";
  if (!PURCHASE_DOCUMENT_TYPES.includes(documentType)) return "Tipo de comprobante inválido";
  if (!supplierName?.trim()) return "El proveedor es obligatorio";
  if (typeof subtotal !== "number" || !Number.isFinite(subtotal) || subtotal < 0) return "El subtotal es inválido";
  if (typeof igv !== "number" || !Number.isFinite(igv) || igv < 0) return "El IGV es inválido";
  if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) return "El total es inválido";
  return null;
};

app.get("/api/purchases", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM purchases ORDER BY purchase_date DESC, id DESC");
  res.json(rows.map(mapPurchase));
});

app.post("/api/purchases", requireAuth, async (req, res) => {
  const { purchaseDate, documentType, documentNumber, supplierName, supplierRuc, description, subtotal, igv, total, receiptImage } = req.body;
  const error = validatePurchase({ purchaseDate, documentType, supplierName, subtotal, igv, total });
  if (error) return res.status(400).json({ error });
  const { rows } = await pool.query(
    `INSERT INTO purchases (purchase_date, document_type, document_number, supplier_name, supplier_ruc, description, subtotal, igv, total, receipt_image)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [
      new Date(purchaseDate), documentType, (documentNumber ?? "").trim(), supplierName.trim(), (supplierRuc ?? "").trim(),
      (description ?? "").trim(), subtotal, igv, total, (receiptImage ?? "").trim(),
    ]
  );
  res.status(201).json(mapPurchase(rows[0]));
});

app.put("/api/purchases/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { purchaseDate, documentType, documentNumber, supplierName, supplierRuc, description, subtotal, igv, total, receiptImage } = req.body;
  const error = validatePurchase({ purchaseDate, documentType, supplierName, subtotal, igv, total });
  if (error) return res.status(400).json({ error });
  const { rows } = await pool.query(
    `UPDATE purchases SET purchase_date = $1, document_type = $2, document_number = $3, supplier_name = $4, supplier_ruc = $5,
       description = $6, subtotal = $7, igv = $8, total = $9, receipt_image = $10 WHERE id = $11 RETURNING *`,
    [
      new Date(purchaseDate), documentType, (documentNumber ?? "").trim(), supplierName.trim(), (supplierRuc ?? "").trim(),
      (description ?? "").trim(), subtotal, igv, total, (receiptImage ?? "").trim(), id,
    ]
  );
  if (rows.length === 0) return res.status(404).json({ error: "Compra no encontrada" });
  res.json(mapPurchase(rows[0]));
});

app.delete("/api/purchases/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { rowCount } = await pool.query("DELETE FROM purchases WHERE id = $1", [id]);
  if (rowCount === 0) return res.status(404).json({ error: "Compra no encontrada" });
  res.status(204).end();
});

// El perfil es solo informativo por ahora: no restringe qué puede ver o
// hacer cada usuario dentro del panel admin.
const USER_ROLES = ["Administrador", "Vendedor"];

app.get("/api/users", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT id, username, role FROM users ORDER BY username");
  res.json(rows);
});

app.post("/api/users", requireAuth, async (req, res) => {
  const username = (req.body.username ?? "").trim();
  const password = req.body.password ?? "";
  const role = USER_ROLES.includes(req.body.role) ? req.body.role : "Vendedor";
  if (!username || !password) return res.status(400).json({ error: "Usuario y contraseña son obligatorios" });
  if (password.length < 6) return res.status(400).json({ error: "La contraseña debe tener al menos 6 caracteres" });
  const { rows: existing } = await pool.query("SELECT id FROM users WHERE lower(username) = lower($1)", [username]);
  if (existing.length > 0) return res.status(409).json({ error: "Ya existe un usuario con ese nombre" });
  const passwordHash = await bcrypt.hash(password, 10);
  const { rows } = await pool.query(
    "INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3) RETURNING id, username, role",
    [username, passwordHash, role]
  );
  res.status(201).json(rows[0]);
});

app.put("/api/users/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const username = (req.body.username ?? "").trim();
  const password = req.body.password ?? "";
  const role = USER_ROLES.includes(req.body.role) ? req.body.role : "Vendedor";
  if (!username) return res.status(400).json({ error: "El usuario es obligatorio" });
  if (password && password.length < 6) return res.status(400).json({ error: "La contraseña debe tener al menos 6 caracteres" });
  const { rows: existing } = await pool.query("SELECT id FROM users WHERE lower(username) = lower($1) AND id != $2", [username, id]);
  if (existing.length > 0) return res.status(409).json({ error: "Ya existe un usuario con ese nombre" });

  const { rows } = password
    ? await pool.query(
        "UPDATE users SET username = $1, password_hash = $2, role = $3 WHERE id = $4 RETURNING id, username, role",
        [username, await bcrypt.hash(password, 10), role, id]
      )
    : await pool.query("UPDATE users SET username = $1, role = $2 WHERE id = $3 RETURNING id, username, role", [username, role, id]);

  if (rows.length === 0) return res.status(404).json({ error: "Usuario no encontrado" });
  res.json(rows[0]);
});

app.delete("/api/users/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { rows: countRows } = await pool.query("SELECT COUNT(*)::int AS count FROM users");
  if (countRows[0].count <= 1) return res.status(400).json({ error: "No puedes eliminar el único usuario administrador" });
  const { rowCount } = await pool.query("DELETE FROM users WHERE id = $1", [id]);
  if (rowCount === 0) return res.status(404).json({ error: "Usuario no encontrado" });
  res.status(204).end();
});

// Lista pública de vendedores (solo id + usuario, nada sensible): la usa
// el registro de pedidos fuera del panel admin para elegir quién lo tomó.
app.get("/api/sellers", async (req, res) => {
  const { rows } = await pool.query("SELECT id, username FROM users WHERE role = 'Vendedor' ORDER BY username");
  res.json(rows);
});

const DELIVERY_TYPES = ["Shalom", "Motorizado Express", "Motorizado Delivery", "Motorizado Cliente", "Olva", "Marvisur"];
// Los que reparten por agencia/courier (no motorizado propio): antes de
// marcarlos "Entregado a delivery" hace falta subir el recibo del envío.
const COURIER_DELIVERY_TYPES = ["Shalom", "Olva", "Marvisur"];
// Tipos de delivery donde tiene sentido "Contraentrega": el motorizado
// propio (Delivery, o el que manda el mismo cliente a recoger), o las
// agencias/courier de arriba. Motorizado Express queda afuera — no lo
// pidieron.
const CHARGE_TYPE_DELIVERY_TYPES = ["Motorizado Delivery", "Motorizado Cliente", ...COURIER_DELIVERY_TYPES];

// Configuración general editable desde Admin > Configuración: tope de
// descuento manual por ítem al registrar un pedido (más alto si quien
// registra tiene sesión de admin abierta, aunque el registro en sí sea
// público, más bajo por el link público sin sesión), el plazo de
// separación (días calendario para cancelar un pedido en "Separación") y a
// cuántos días de ese plazo se enciende la bandera de alerta en el panel de
// Pedidos. Vive en la fila única de settings.
const mapSettings = (row) => ({
  maxItemDiscountPublic: Number(row.max_item_discount_public),
  maxItemDiscountAdmin: Number(row.max_item_discount_admin),
  separationDays: Number(row.separation_days),
  nearSeparationDeadlineDays: Number(row.near_separation_deadline_days),
  paymentGatewayLogo: row.payment_gateway_logo,
  requireDeliveryReceipt: row.require_delivery_receipt,
  whatsappSemiAutomatic: row.whatsapp_semi_automatic,
  requireMobileVerification: row.require_mobile_verification,
});

const getSettings = async () => {
  const { rows } = await pool.query("SELECT * FROM settings WHERE id = 1");
  return mapSettings(rows[0]);
};

app.get("/api/settings", async (req, res) => {
  res.json(await getSettings());
});

app.put("/api/settings", requireAuth, async (req, res) => {
  const {
    maxItemDiscountPublic, maxItemDiscountAdmin, separationDays, nearSeparationDeadlineDays, paymentGatewayLogo,
    requireDeliveryReceipt, whatsappSemiAutomatic, requireMobileVerification,
  } = req.body;
  if (typeof maxItemDiscountPublic !== "number" || !Number.isFinite(maxItemDiscountPublic) || maxItemDiscountPublic < 0) {
    return res.status(400).json({ error: "El descuento máximo del link público es inválido" });
  }
  if (typeof maxItemDiscountAdmin !== "number" || !Number.isFinite(maxItemDiscountAdmin) || maxItemDiscountAdmin < 0) {
    return res.status(400).json({ error: "El descuento máximo con sesión de admin es inválido" });
  }
  if (typeof separationDays !== "number" || !Number.isFinite(separationDays) || separationDays <= 0) {
    return res.status(400).json({ error: "El plazo de separación es inválido" });
  }
  if (typeof nearSeparationDeadlineDays !== "number" || !Number.isFinite(nearSeparationDeadlineDays) || nearSeparationDeadlineDays < 0) {
    return res.status(400).json({ error: "Los días para la alerta de plazo próximo son inválidos" });
  }
  const { rows } = await pool.query(
    `UPDATE settings SET max_item_discount_public = $1, max_item_discount_admin = $2, separation_days = $3,
       near_separation_deadline_days = $4, payment_gateway_logo = $5, require_delivery_receipt = $6,
       whatsapp_semi_automatic = $7, require_mobile_verification = $8 WHERE id = 1 RETURNING *`,
    [
      maxItemDiscountPublic, maxItemDiscountAdmin, separationDays, nearSeparationDeadlineDays, (paymentGatewayLogo ?? "").trim(),
      Boolean(requireDeliveryReceipt), Boolean(whatsappSemiAutomatic), Boolean(requireMobileVerification),
    ]
  );
  res.json(mapSettings(rows[0]));
});

// Logos de tarjetas aceptadas, mostrados en el paso de pago con tarjeta del
// checkout — GET público (el checkout no siempre tiene sesión), alta/baja
// solo con sesión de admin.
app.get("/api/payment-card-logos", async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM payment_card_logos ORDER BY display_order, id");
  res.json(rows.map((r) => ({ id: r.id, image: r.image, displayOrder: r.display_order })));
});

app.post("/api/payment-card-logos", requireAuth, async (req, res) => {
  const image = (req.body.image ?? "").toString().trim();
  if (!image) return res.status(400).json({ error: "Sube una imagen" });
  const { rows: maxRows } = await pool.query("SELECT COALESCE(MAX(display_order), 0) AS max FROM payment_card_logos");
  const { rows } = await pool.query(
    "INSERT INTO payment_card_logos (image, display_order) VALUES ($1, $2) RETURNING *",
    [image, Number(maxRows[0].max) + 1]
  );
  res.status(201).json({ id: rows[0].id, image: rows[0].image, displayOrder: rows[0].display_order });
});

app.delete("/api/payment-card-logos/:id", requireAuth, async (req, res) => {
  const { rowCount } = await pool.query("DELETE FROM payment_card_logos WHERE id = $1", [Number(req.params.id)]);
  if (rowCount === 0) return res.status(404).json({ error: "No encontrado" });
  res.status(204).end();
});

// Configuración por tipo de delivery: el logo para la esquina de la
// etiqueta de envío impresa, y si aparece como opción elegible en el
// registro de cliente público — mantenimiento fijo (no se agregan/quitan
// tipos, solo se edita cada uno), por eso PUT hace upsert en vez de haber
// un POST/DELETE como en payment-card-logos.
const DELIVERY_CORNER_LOGO_TYPES = ["Shalom", "Motorizado Express", "Motorizado Delivery", "Motorizado Cliente", "Olva", "Marvisur"];
const mapDeliveryCornerLogo = (r) => ({
  deliveryType: r.delivery_type,
  image: r.image,
  visible: r.visible,
  displayName: r.display_name,
  description: r.description,
});

app.get("/api/delivery-corner-logos", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM delivery_corner_logos ORDER BY delivery_type");
  res.json(rows.map(mapDeliveryCornerLogo));
});

// PUT parcial: solo actualiza los campos presentes en el body (la subida de
// logo no manda "visible"/"displayName", el toggle de visibilidad no manda
// "image"/"displayName", etc.) — el resto conserva lo que ya había.
app.put("/api/delivery-corner-logos/:deliveryType", requireAuth, async (req, res) => {
  const { deliveryType } = req.params;
  if (!DELIVERY_CORNER_LOGO_TYPES.includes(deliveryType)) {
    return res.status(400).json({ error: "Tipo de delivery inválido" });
  }
  const { rows: existingRows } = await pool.query("SELECT * FROM delivery_corner_logos WHERE delivery_type = $1", [deliveryType]);
  const existing = existingRows[0] ?? { image: "", visible: true, display_name: "", description: "" };
  const image = req.body.image !== undefined ? req.body.image.toString().trim() : existing.image;
  const visible = req.body.visible !== undefined ? Boolean(req.body.visible) : existing.visible;
  const displayName = req.body.displayName !== undefined ? req.body.displayName.toString().trim() : existing.display_name;
  const description = req.body.description !== undefined ? req.body.description.toString().trim() : existing.description;
  const { rows } = await pool.query(
    `INSERT INTO delivery_corner_logos (delivery_type, image, visible, display_name, description) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (delivery_type) DO UPDATE SET image = $2, visible = $3, display_name = $4, description = $5 RETURNING *`,
    [deliveryType, image, visible, displayName, description]
  );
  res.json(mapDeliveryCornerLogo(rows[0]));
});

// Público (sin sesión): nombre a mostrar, logo, descripción y visibilidad
// de cada tipo de delivery — usado tanto por el <select> del registro de
// cliente por link (filtra por visible; la descripción se muestra debajo
// del campo al elegir un tipo) como por cualquier otra pantalla que solo
// necesita resolver la etiqueta visible de un tipo ya elegido (sin
// filtrar), y por la franja de confianza del Header (logos de los
// visibles). Los 6 tipos siempre, no solo los visibles.
app.get("/api/delivery-types", async (req, res) => {
  const { rows } = await pool.query(
    "SELECT delivery_type, display_name, image, description, visible FROM delivery_corner_logos ORDER BY delivery_type"
  );
  res.json(
    rows.map((r) => ({
      deliveryType: r.delivery_type,
      displayName: r.display_name,
      image: r.image,
      description: r.description,
      visible: r.visible,
    }))
  );
});

const DELIVERY_MODE_REQUIRED = ["Shalom", "Olva"];
const DELIVERY_MODES = ["Terrestre", "Aéreo"];
// Solo Shalom tiene sedes cargadas por ahora; cuando se cargue Olva se
// agrega aquí también.
const AGENCY_REQUIRED = ["Shalom"];
// Los tipos "motorizado" reparten a domicilio, así que piden la dirección
// exacta del cliente.
const ADDRESS_REQUIRED = ["Motorizado Express", "Motorizado Delivery"];

const mapCustomer = (row) => ({
  id: row.id,
  documentType: row.document_type,
  documentNumber: row.document_number,
  firstName: row.first_name,
  paternalSurname: row.paternal_surname,
  maternalSurname: row.maternal_surname,
  mobile: row.mobile,
  country: row.country,
  department: row.department,
  province: row.province,
  district: row.district,
  deliveryType: row.delivery_type,
  deliveryMode: row.delivery_mode,
  agency: row.agency,
  address: row.address,
  locationLat: row.location_lat === null || row.location_lat === undefined ? null : Number(row.location_lat),
  locationLng: row.location_lng === null || row.location_lng === undefined ? null : Number(row.location_lng),
  differentReceiver: row.different_receiver,
  receiverDocumentType: row.receiver_document_type,
  receiverDocumentNumber: row.receiver_document_number,
  receiverFirstName: row.receiver_first_name,
  receiverPaternalSurname: row.receiver_paternal_surname,
  receiverMaternalSurname: row.receiver_maternal_surname,
  receiverMobile: row.receiver_mobile,
});

// El DNI peruano siempre tiene 8 dígitos — a diferencia de Carné de
// Extranjería/Pasaporte/RUC, que no tienen un formato fijo acá.
const DNI_REGEX = /^\d{8}$/;

// Autocompletado de nombres por DNI (registro público de cliente y panel
// admin). Público — es la misma info consultable en cualquier web de RENIEC.
app.get("/api/document-lookup/dni/:number", async (req, res) => {
  if (!DNI_REGEX.test(req.params.number)) return res.status(400).json({ error: "DNI inválido" });
  const result = await lookupDni(req.params.number);
  if (!result) return res.status(404).json({ error: "No se encontró información para ese DNI" });
  res.json(result);
});

// Traduce una violación de las restricciones UNIQUE de customers (23505) al
// mensaje correspondiente, según cuál de los dos índices la disparó.
const customerConflictMessage = (err) =>
  err.constraint === "customers_mobile_unique"
    ? "Ya existe un cliente con ese número de celular"
    : "Ya existe un cliente con ese tipo y número de documento";

const validateCustomer = (body) => {
  const { documentType, documentNumber, firstName, paternalSurname, mobile, department, province, district, deliveryType, deliveryMode, agency, address } = body;
  if (!documentType?.trim() || !documentNumber?.trim() || !firstName?.trim() || !paternalSurname?.trim() || !mobile?.trim() || !department?.trim() || !province?.trim() || !district?.trim()) {
    return "Completa todos los campos requeridos";
  }
  if (documentType === "DNI" && !DNI_REGEX.test(documentNumber.trim())) {
    return "El DNI debe tener 8 dígitos";
  }
  if (!DELIVERY_TYPES.includes(deliveryType)) {
    return "Tipo de delivery inválido";
  }
  if (DELIVERY_MODE_REQUIRED.includes(deliveryType) && !DELIVERY_MODES.includes(deliveryMode)) {
    return "Selecciona si el envío es terrestre o aéreo";
  }
  if (AGENCY_REQUIRED.includes(deliveryType) && !agency?.trim()) {
    return "Selecciona la sede de recojo";
  }
  if (ADDRESS_REQUIRED.includes(deliveryType) && !address?.trim()) {
    return "Ingresa la dirección de entrega";
  }
  if (body.differentReceiver) {
    const { receiverDocumentType, receiverDocumentNumber, receiverFirstName, receiverPaternalSurname, receiverMobile } = body;
    if (!receiverDocumentType?.trim() || !receiverDocumentNumber?.trim() || !receiverFirstName?.trim() || !receiverPaternalSurname?.trim() || !receiverMobile?.trim()) {
      return "Completa todos los datos obligatorios de quién recepciona el envío";
    }
    if (receiverDocumentType === "DNI" && !DNI_REGEX.test(receiverDocumentNumber.trim())) {
      return "El DNI de quién recepciona debe tener 8 dígitos";
    }
  }
  return null;
};

app.get("/api/customers", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM customers ORDER BY id DESC");
  res.json(rows.map(mapCustomer));
});

const isFiniteNumber = (n) => typeof n === "number" && Number.isFinite(n);

const insertCustomer = async (body, passwordHash = null) => {
  const {
    documentType, documentNumber, firstName, paternalSurname, maternalSurname,
    mobile, department, province, district, deliveryType, deliveryMode, agency, address,
    locationLat, locationLng, differentReceiver,
    receiverDocumentType, receiverDocumentNumber, receiverFirstName, receiverPaternalSurname, receiverMaternalSurname, receiverMobile,
  } = body;
  const deliveryModeValue = DELIVERY_MODE_REQUIRED.includes(deliveryType) ? deliveryMode : null;
  const agencyValue = AGENCY_REQUIRED.includes(deliveryType) ? (agency ?? "").trim() : "";
  const addressValue = ADDRESS_REQUIRED.includes(deliveryType) ? (address ?? "").trim() : "";
  const locationLatValue = ADDRESS_REQUIRED.includes(deliveryType) && isFiniteNumber(locationLat) ? locationLat : null;
  const locationLngValue = ADDRESS_REQUIRED.includes(deliveryType) && isFiniteNumber(locationLng) ? locationLng : null;
  const differentReceiverValue = Boolean(differentReceiver);
  const receiverDocumentTypeValue = differentReceiverValue ? (receiverDocumentType ?? "").trim() : "";
  const receiverDocumentNumberValue = differentReceiverValue ? (receiverDocumentNumber ?? "").trim() : "";
  const receiverFirstNameValue = differentReceiverValue ? (receiverFirstName ?? "").trim() : "";
  const receiverPaternalSurnameValue = differentReceiverValue ? (receiverPaternalSurname ?? "").trim() : "";
  const receiverMaternalSurnameValue = differentReceiverValue ? (receiverMaternalSurname ?? "").trim() : "";
  const receiverMobileValue = differentReceiverValue ? (receiverMobile ?? "").trim() : "";
  await ensureDistrictExists(province, district);
  const { rows } = await pool.query(
    `INSERT INTO customers (document_type, document_number, first_name, paternal_surname, maternal_surname, mobile, country, department, province, district, delivery_type, delivery_mode, agency, address, password_hash, location_lat, location_lng, different_receiver, receiver_document_type, receiver_document_number, receiver_first_name, receiver_paternal_surname, receiver_maternal_surname, receiver_mobile)
     VALUES ($1, $2, $3, $4, $5, $6, 'Perú', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23) RETURNING *`,
    [
      documentType, documentNumber.trim(), firstName.trim(), paternalSurname.trim(), (maternalSurname ?? "").trim(), mobile.trim(), department, province, district.trim(), deliveryType, deliveryModeValue, agencyValue, addressValue, passwordHash, locationLatValue, locationLngValue,
      differentReceiverValue, receiverDocumentTypeValue, receiverDocumentNumberValue, receiverFirstNameValue, receiverPaternalSurnameValue, receiverMaternalSurnameValue, receiverMobileValue,
    ]
  );
  return rows[0];
};

// Si ya existe un cliente con ese documento pero nunca creó cuenta (lo
// registró un vendedor), esto "reclama" ese registro: actualiza su perfil
// y le pone contraseña, en vez de duplicarlo. Si ya tiene cuenta, avisa
// que inicie sesión en vez de registrarse de nuevo.
const claimOrCreateCustomerAccount = async (body, passwordHash) => {
  const trimmedDoc = (body.documentNumber ?? "").trim();
  if (trimmedDoc) {
    const { rows: existing } = await pool.query(
      "SELECT id, password_hash FROM customers WHERE document_type = $1 AND document_number = $2",
      [body.documentType, trimmedDoc]
    );
    if (existing.length > 0) {
      if (existing[0].password_hash) {
        throw new Error("ACCOUNT_EXISTS");
      }
      const { firstName, paternalSurname, maternalSurname, mobile, department, province, district, deliveryType, deliveryMode, agency, address, locationLat, locationLng } = body;
      const deliveryModeValue = DELIVERY_MODE_REQUIRED.includes(deliveryType) ? deliveryMode : null;
      const agencyValue = AGENCY_REQUIRED.includes(deliveryType) ? (agency ?? "").trim() : "";
      const addressValue = ADDRESS_REQUIRED.includes(deliveryType) ? (address ?? "").trim() : "";
      // Este formulario (creación de cuenta) no captura ubicación, así que
      // si no viene en el body se conserva la que ya tuviera el registro.
      const locationLatParam = isFiniteNumber(locationLat) ? locationLat : null;
      const locationLngParam = isFiniteNumber(locationLng) ? locationLng : null;
      await ensureDistrictExists(province, district);
      const { rows } = await pool.query(
        `UPDATE customers SET first_name = $1, paternal_surname = $2, maternal_surname = $3, mobile = $4,
           department = $5, province = $6, district = $7, delivery_type = $8, delivery_mode = $9, agency = $10, address = $11,
           password_hash = $12, location_lat = COALESCE($14, location_lat), location_lng = COALESCE($15, location_lng)
         WHERE id = $13 RETURNING *`,
        [
          firstName.trim(), paternalSurname.trim(), (maternalSurname ?? "").trim(), mobile.trim(),
          department, province, district.trim(), deliveryType, deliveryModeValue, agencyValue, addressValue,
          passwordHash, existing[0].id, locationLatParam, locationLngParam,
        ]
      );
      return rows[0];
    }
  }
  return insertCustomer(body, passwordHash);
};

app.post("/api/customers", requireAuth, async (req, res) => {
  const error = validateCustomer(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const row = await insertCustomer(req.body);
    res.status(201).json(mapCustomer(row));
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: customerConflictMessage(err) });
    throw err;
  }
});

// El celular peruano siempre tiene 9 dígitos y empieza en 9 — mismo formato
// que ya se pide en el placeholder del campo Celular del formulario.
const PERU_MOBILE_REGEX = /^9\d{8}$/;

// Verificación de celular por PIN de WhatsApp, solo para el registro público
// de clientes (ver /api/customers/register más abajo). Un endpoint público
// que dispara un WhatsApp real hacia cualquier número necesita un freno de
// abuso: máx. 1 solicitud cada 60s y 5 por hora, por celular.
app.post("/api/customers/mobile-verification/request", async (req, res) => {
  const mobile = (req.body.mobile ?? "").toString().trim();
  if (!PERU_MOBILE_REGEX.test(mobile)) {
    return res.status(400).json({ error: "Ingresa un celular peruano válido (9 dígitos, empieza en 9)" });
  }
  const { rows: existingRows } = await pool.query("SELECT * FROM mobile_verifications WHERE mobile = $1", [mobile]);
  const existing = existingRows[0];
  const now = new Date();
  if (existing && now - new Date(existing.created_at) < 60_000) {
    return res.status(429).json({ error: "Espera unos segundos antes de solicitar otro código" });
  }
  let windowStart = existing?.window_start ?? now;
  let requestCount = existing?.request_count ?? 0;
  if (!existing || now - new Date(existing.window_start) > 3_600_000) {
    windowStart = now;
    requestCount = 0;
  }
  if (requestCount >= 5) {
    return res.status(429).json({ error: "Demasiados intentos, intenta en una hora" });
  }
  const pin = String(randomInt(1000, 10000));
  const expiresAt = new Date(now.getTime() + 10 * 60_000);
  await pool.query(
    `INSERT INTO mobile_verifications (mobile, pin, expires_at, verified, attempts, request_count, window_start, created_at)
     VALUES ($1, $2, $3, false, 0, $4, $5, $6)
     ON CONFLICT (mobile) DO UPDATE SET pin = $2, expires_at = $3, verified = false, attempts = 0, request_count = $4, window_start = $5, created_at = $6`,
    [mobile, pin, expiresAt, requestCount + 1, windowStart, now]
  );
  const sent = await sendMobileVerificationPin(mobile, pin);
  if (!sent) {
    return res.status(502).json({ error: "No se pudo enviar el código por WhatsApp. Intenta nuevamente." });
  }
  res.json({ sent: true });
});

app.post("/api/customers/mobile-verification/confirm", async (req, res) => {
  const mobile = (req.body.mobile ?? "").toString().trim();
  const pin = (req.body.pin ?? "").toString().trim();
  if (!mobile || !pin) return res.status(400).json({ error: "Ingresa el código enviado por WhatsApp" });
  const { rows } = await pool.query("SELECT * FROM mobile_verifications WHERE mobile = $1", [mobile]);
  const record = rows[0];
  if (!record) return res.status(400).json({ error: "Solicita el código primero" });
  if (new Date() > new Date(record.expires_at)) {
    return res.status(400).json({ error: "El código venció, solicita uno nuevo" });
  }
  if (record.attempts >= 5) {
    return res.status(429).json({ error: "Demasiados intentos, solicita un nuevo código" });
  }
  if (record.pin !== pin) {
    await pool.query("UPDATE mobile_verifications SET attempts = attempts + 1 WHERE mobile = $1", [mobile]);
    return res.status(400).json({ error: "Código incorrecto" });
  }
  await pool.query("UPDATE mobile_verifications SET verified = true WHERE mobile = $1", [mobile]);
  res.json({ verified: true });
});

// Registro público de clientes: pensado para un link fuera del panel admin
// que solo permite CREAR un cliente (sin sesión). No expone listar, editar
// ni eliminar — eso sigue exclusivamente en /api/customers con requireAuth.
app.post("/api/customers/register", async (req, res) => {
  const error = validateCustomer(req.body);
  if (error) return res.status(400).json({ error });
  const mobile = (req.body.mobile ?? "").toString().trim();
  const { requireMobileVerification } = await getSettings();
  if (requireMobileVerification) {
    const { rows: verificationRows } = await pool.query("SELECT verified FROM mobile_verifications WHERE mobile = $1", [mobile]);
    if (!verificationRows[0]?.verified) {
      return res.status(400).json({ error: "Verifica tu celular con el código antes de registrarte" });
    }
  }
  try {
    const row = await insertCustomer(req.body);
    const customer = mapCustomer(row);
    await pool.query("DELETE FROM mobile_verifications WHERE mobile = $1", [mobile]);
    res.status(201).json(customer);
    // No se espera la respuesta de WhatsApp para no atrasar la del registro
    // — sendCustomerRegistrationWhatsApp nunca lanza, así que esto es seguro.
    sendCustomerRegistrationWhatsApp(customer);
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: customerConflictMessage(err) });
    throw err;
  }
});

// Registro público de clientes, pero relajado: lo usa Regularización de
// Separaciones, donde suele haber datos históricos incompletos. Solo exige
// nombre y celular; el resto de campos queda opcional (se guardan vacíos si
// no vienen). No lo usa el registro de cliente normal ni el panel admin,
// que siguen pidiendo todos los campos vía validateCustomer/insertCustomer.
app.post("/api/customers/register-minimal", async (req, res) => {
  if (!req.body.firstName?.trim() || !req.body.mobile?.trim()) {
    return res.status(400).json({ error: "Ingresa al menos el nombre y el celular" });
  }
  const body = {
    documentType: (req.body.documentType || "").trim(),
    documentNumber: (req.body.documentNumber || "").trim(),
    firstName: req.body.firstName,
    paternalSurname: req.body.paternalSurname || "",
    maternalSurname: req.body.maternalSurname,
    mobile: req.body.mobile,
    department: (req.body.department || "").trim(),
    province: (req.body.province || "").trim(),
    district: req.body.district || "",
    deliveryType: DELIVERY_TYPES.includes(req.body.deliveryType) ? req.body.deliveryType : "Motorizado Express",
    deliveryMode: req.body.deliveryMode,
    agency: req.body.agency,
    address: req.body.address,
  };
  try {
    const row = await insertCustomer(body);
    res.status(201).json(mapCustomer(row));
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: customerConflictMessage(err) });
    throw err;
  }
});

app.put("/api/customers/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const error = validateCustomer(req.body);
  if (error) return res.status(400).json({ error });
  const {
    documentType, documentNumber, firstName, paternalSurname, maternalSurname,
    mobile, department, province, district, deliveryType, deliveryMode, agency, address,
    locationLat, locationLng, differentReceiver,
    receiverDocumentType, receiverDocumentNumber, receiverFirstName, receiverPaternalSurname, receiverMaternalSurname, receiverMobile,
  } = req.body;
  const deliveryModeValue = DELIVERY_MODE_REQUIRED.includes(deliveryType) ? deliveryMode : null;
  const agencyValue = AGENCY_REQUIRED.includes(deliveryType) ? (agency ?? "").trim() : "";
  const addressValue = ADDRESS_REQUIRED.includes(deliveryType) ? (address ?? "").trim() : "";
  // El panel admin no edita la ubicación GPS, así que si no viene en el
  // body se conserva la que ya tuviera el cliente.
  const locationLatParam = isFiniteNumber(locationLat) ? locationLat : null;
  const locationLngParam = isFiniteNumber(locationLng) ? locationLng : null;
  const differentReceiverValue = Boolean(differentReceiver);
  const receiverDocumentTypeValue = differentReceiverValue ? (receiverDocumentType ?? "").trim() : "";
  const receiverDocumentNumberValue = differentReceiverValue ? (receiverDocumentNumber ?? "").trim() : "";
  const receiverFirstNameValue = differentReceiverValue ? (receiverFirstName ?? "").trim() : "";
  const receiverPaternalSurnameValue = differentReceiverValue ? (receiverPaternalSurname ?? "").trim() : "";
  const receiverMaternalSurnameValue = differentReceiverValue ? (receiverMaternalSurname ?? "").trim() : "";
  const receiverMobileValue = differentReceiverValue ? (receiverMobile ?? "").trim() : "";
  await ensureDistrictExists(province, district);
  try {
    const { rows } = await pool.query(
      `UPDATE customers SET document_type = $1, document_number = $2, first_name = $3, paternal_surname = $4,
         maternal_surname = $5, mobile = $6, department = $7, province = $8, district = $9, delivery_type = $10, delivery_mode = $11, agency = $12, address = $13,
         location_lat = COALESCE($15, location_lat), location_lng = COALESCE($16, location_lng),
         different_receiver = $17, receiver_document_type = $18, receiver_document_number = $19, receiver_first_name = $20, receiver_paternal_surname = $21, receiver_maternal_surname = $22, receiver_mobile = $23
       WHERE id = $14 RETURNING *`,
      [
        documentType, documentNumber.trim(), firstName.trim(), paternalSurname.trim(), (maternalSurname ?? "").trim(), mobile.trim(), department, province, district.trim(), deliveryType, deliveryModeValue, agencyValue, addressValue, id, locationLatParam, locationLngParam,
        differentReceiverValue, receiverDocumentTypeValue, receiverDocumentNumberValue, receiverFirstNameValue, receiverPaternalSurnameValue, receiverMaternalSurnameValue, receiverMobileValue,
      ]
    );
    if (rows.length === 0) return res.status(404).json({ error: "Cliente no encontrado" });
    res.json(mapCustomer(rows[0]));
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: customerConflictMessage(err) });
    throw err;
  }
});

app.delete("/api/customers/:id", requireAuth, async (req, res) => {
  const { rowCount } = await pool.query("DELETE FROM customers WHERE id = $1", [Number(req.params.id)]);
  if (rowCount === 0) return res.status(404).json({ error: "Cliente no encontrado" });
  res.status(204).end();
});

// Búsqueda pública de un cliente por su propio código o número de documento
// (el cliente se identifica a sí mismo). Pensada para el registro de
// pedidos fuera del panel admin: no expone el listado completo.
app.get("/api/customers/lookup", async (req, res) => {
  const code = (req.query.code ?? "").toString().trim();
  const documentNumber = (req.query.documentNumber ?? "").toString().trim();
  if (!code && !documentNumber) {
    return res.status(400).json({ error: "Indica el código de cliente o el número de documento" });
  }
  if (code && !Number.isInteger(Number(code))) {
    return res.status(404).json({ error: "No se encontró ningún cliente con ese dato" });
  }
  const { rows } = code
    ? await pool.query("SELECT * FROM customers WHERE id = $1", [Number(code)])
    : await pool.query("SELECT * FROM customers WHERE document_number = $1", [documentNumber]);
  if (rows.length === 0) return res.status(404).json({ error: "No se encontró ningún cliente con ese dato" });
  res.json(mapCustomer(rows[0]));
});

// Registro de cuenta de cliente (con contraseña), para iniciar sesión en la
// tienda y dejar valoraciones. Mismos datos que el registro de cliente
// normal, más contraseña. Si ya existe un cliente con ese documento sin
// cuenta (lo registró un vendedor), la "reclama" en vez de duplicarlo.
app.post("/api/customers/register-account", async (req, res) => {
  const error = validateCustomer(req.body);
  if (error) return res.status(400).json({ error });
  const { password } = req.body;
  if (!password || password.length < 6) {
    return res.status(400).json({ error: "La contraseña debe tener al menos 6 caracteres" });
  }
  const mobile = (req.body.mobile ?? "").toString().trim();
  const { rows: verificationRows } = await pool.query("SELECT verified FROM mobile_verifications WHERE mobile = $1", [mobile]);
  if (!verificationRows[0]?.verified) {
    return res.status(400).json({ error: "Verifica tu celular con el código antes de registrarte" });
  }
  try {
    const passwordHash = await bcrypt.hash(password, 10);
    const row = await claimOrCreateCustomerAccount(req.body, passwordHash);
    const customer = mapCustomer(row);
    await pool.query("DELETE FROM mobile_verifications WHERE mobile = $1", [mobile]);
    setCustomerAuthCookie(res, signCustomerToken(row.id));
    res.status(201).json(customer);
    sendCustomerAccountWhatsApp(customer);
  } catch (err) {
    if (err.message === "ACCOUNT_EXISTS") {
      return res.status(409).json({ error: "Ya existe una cuenta con ese documento. Inicia sesión." });
    }
    if (err.code === "23505") return res.status(409).json({ error: customerConflictMessage(err) });
    throw err;
  }
});

// El cliente puede iniciar sesión con su documento, su celular o su código
// de cliente — lo que le resulte más fácil de recordar.
app.post("/api/customers/login", async (req, res) => {
  const identifier = (req.body.identifier ?? "").toString().trim();
  const { password } = req.body;
  if (!identifier || !password) {
    return res.status(400).json({ error: "Ingresa tu usuario y contraseña" });
  }
  const { rows } = await pool.query(
    `SELECT * FROM customers
     WHERE password_hash IS NOT NULL AND (document_number = $1 OR mobile = $1 OR id::text = $1)
     LIMIT 1`,
    [identifier]
  );
  const customer = rows[0];
  const valid = customer && (await bcrypt.compare(password, customer.password_hash));
  if (!valid) return res.status(401).json({ error: "Usuario o contraseña incorrectos" });
  setCustomerAuthCookie(res, signCustomerToken(customer.id));
  res.json(mapCustomer(customer));
});

app.post("/api/customers/logout", (req, res) => {
  res.clearCookie(CUSTOMER_COOKIE_NAME);
  res.status(204).end();
});

// Mensaje genérico: nunca revela si el identificador corresponde a una
// cuenta real (evita que alguien use este endpoint para enumerar clientes).
const FORGOT_PASSWORD_MESSAGE = "Si el dato coincide con una cuenta, te enviamos un WhatsApp con el link para restablecer tu contraseña";

app.post("/api/customers/forgot-password", async (req, res) => {
  const identifier = (req.body.identifier ?? "").toString().trim();
  if (!identifier) return res.status(400).json({ error: "Ingresa tu documento, celular o código de cliente" });
  const { rows } = await pool.query(
    "SELECT id, mobile FROM customers WHERE password_hash IS NOT NULL AND (document_number = $1 OR mobile = $1 OR id::text = $1) LIMIT 1",
    [identifier]
  );
  const customer = rows[0];
  if (customer) {
    const { rows: recentRows } = await pool.query(
      "SELECT created_at FROM password_resets WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1",
      [customer.id]
    );
    const onCooldown = recentRows[0] && new Date() - new Date(recentRows[0].created_at) < 60_000;
    if (!onCooldown) {
      const token = randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + 30 * 60_000);
      await pool.query(
        "INSERT INTO password_resets (token, customer_id, expires_at) VALUES ($1, $2, $3)",
        [token, customer.id, expiresAt]
      );
      sendPasswordResetWhatsApp(customer.mobile, token);
    }
  }
  res.json({ message: FORGOT_PASSWORD_MESSAGE });
});

app.post("/api/customers/reset-password", async (req, res) => {
  const token = (req.body.token ?? "").toString().trim();
  const { password } = req.body;
  if (!password || password.length < 6) {
    return res.status(400).json({ error: "La contraseña debe tener al menos 6 caracteres" });
  }
  const { rows } = await pool.query("SELECT * FROM password_resets WHERE token = $1", [token]);
  const resetRow = rows[0];
  if (!resetRow || resetRow.used || new Date() > new Date(resetRow.expires_at)) {
    return res.status(400).json({ error: "El link venció o ya se usó, solicita uno nuevo" });
  }
  const passwordHash = await bcrypt.hash(password, 10);
  const { rows: customerRows } = await pool.query(
    "UPDATE customers SET password_hash = $1 WHERE id = $2 RETURNING *",
    [passwordHash, resetRow.customer_id]
  );
  await pool.query("UPDATE password_resets SET used = true WHERE token = $1", [token]);
  const customer = customerRows[0];
  setCustomerAuthCookie(res, signCustomerToken(customer.id));
  res.json(mapCustomer(customer));
});

app.get("/api/customers/me", requireCustomerAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM customers WHERE id = $1", [req.customerId]);
  if (rows.length === 0) return res.status(401).json({ error: "Sesión inválida" });
  res.json(mapCustomer(rows[0]));
});

const mapReview = (row) => ({
  id: row.id,
  customerId: row.customer_id,
  customerName: `${row.first_name} ${(row.paternal_surname ?? "").charAt(0)}${row.paternal_surname ? "." : ""}`.trim(),
  rating: row.rating,
  comment: row.comment,
  createdAt: row.created_at,
});

// Valoraciones de la tienda (no de un producto en particular): se muestran
// al final de la página de inicio. Un cliente solo puede tener una — si
// vuelve a enviar, se actualiza la que ya tenía (UNIQUE en customer_id).
app.get("/api/reviews", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.*, c.first_name, c.paternal_surname FROM reviews r
     JOIN customers c ON c.id = r.customer_id
     ORDER BY r.created_at DESC LIMIT 100`
  );
  res.json(rows.map(mapReview));
});

app.post("/api/reviews", requireCustomerAuth, async (req, res) => {
  const { rating, comment } = req.body;
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: "La calificación debe ser de 1 a 5 estrellas" });
  }
  if (!comment?.trim()) {
    return res.status(400).json({ error: "Escribe tu comentario" });
  }
  const { rows } = await pool.query(
    `INSERT INTO reviews (customer_id, rating, comment)
     VALUES ($1, $2, $3)
     ON CONFLICT (customer_id) DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, created_at = now()
     RETURNING id`,
    [req.customerId, rating, comment.trim()]
  );
  const { rows: withName } = await pool.query(
    "SELECT r.*, c.first_name, c.paternal_surname FROM reviews r JOIN customers c ON c.id = r.customer_id WHERE r.id = $1",
    [rows[0].id]
  );
  res.status(201).json(mapReview(withName[0]));
});

const mapProductReview = (row) => ({
  id: row.id,
  customerId: row.customer_id,
  customerName: `${row.first_name} ${(row.paternal_surname ?? "").charAt(0)}${row.paternal_surname ? "." : ""}`.trim(),
  productId: row.product_id,
  rating: row.rating,
  comment: row.comment,
  createdAt: row.created_at,
});

// El cliente solo puede valorar un producto que de verdad le hayan
// entregado — mismo criterio que "Entregado a delivery" en el resto del
// sistema (el link de reseña se manda recién en ese momento), así que no
// alcanza con conocer el customerId/productId del link para forjar una
// valoración de un producto nunca comprado.
const isEligibleForProductReview = async (customerId, productId) => {
  const { rows } = await pool.query(
    `SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id
     WHERE o.customer_id = $1 AND oi.product_id = $2 AND o.status = 'Entregado a delivery' LIMIT 1`,
    [customerId, productId]
  );
  return rows.length > 0;
};

// Valoraciones públicas de un producto en particular — se muestran en su
// página de detalle (ver ProductReviews.tsx).
app.get("/api/products/:id/reviews", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT pr.*, c.first_name, c.paternal_surname FROM product_reviews pr
     JOIN customers c ON c.id = pr.customer_id
     WHERE pr.product_id = $1
     ORDER BY pr.created_at DESC LIMIT 100`,
    [Number(req.params.id)]
  );
  res.json(rows.map(mapProductReview));
});

// Datos para la página pública del link de reseña
// (/resena-producto/:customerId/:productId, ver ProductReviewLink.tsx):
// nombre del cliente y del producto para personalizar el saludo, si ya
// dejó una valoración antes (para precargar el formulario en modo edición)
// y si el link es legítimo (eligible) — sin esto último, cualquiera podría
// abrir el link con un customerId/productId inventado.
app.get("/api/product-reviews/:customerId/:productId", async (req, res) => {
  const customerId = Number(req.params.customerId);
  const productId = Number(req.params.productId);
  const { rows: customerRows } = await pool.query("SELECT first_name FROM customers WHERE id = $1", [customerId]);
  const { rows: productRows } = await pool.query("SELECT name, image FROM products WHERE id = $1", [productId]);
  if (customerRows.length === 0 || productRows.length === 0) {
    return res.status(404).json({ error: "Link inválido" });
  }
  const eligible = await isEligibleForProductReview(customerId, productId);
  const { rows: existingRows } = await pool.query(
    "SELECT rating, comment FROM product_reviews WHERE customer_id = $1 AND product_id = $2",
    [customerId, productId]
  );
  res.json({
    customerFirstName: customerRows[0].first_name,
    productName: productRows[0].name,
    productImage: productRows[0].image,
    eligible,
    existingReview: existingRows[0] ?? null,
  });
});

app.post("/api/product-reviews", async (req, res) => {
  const customerId = Number(req.body.customerId);
  const productId = Number(req.body.productId);
  const { rating, comment } = req.body;
  if (!Number.isInteger(customerId) || !Number.isInteger(productId)) {
    return res.status(400).json({ error: "Link inválido" });
  }
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: "La calificación debe ser de 1 a 5 estrellas" });
  }
  if (!comment?.trim()) {
    return res.status(400).json({ error: "Escribe tu comentario" });
  }
  if (!(await isEligibleForProductReview(customerId, productId))) {
    return res.status(403).json({ error: "Solo puedes valorar productos que ya te hayan entregado" });
  }
  const { rows } = await pool.query(
    `INSERT INTO product_reviews (customer_id, product_id, rating, comment)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (customer_id, product_id) DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, created_at = now()
     RETURNING id`,
    [customerId, productId, rating, comment.trim()]
  );
  const { rows: withName } = await pool.query(
    "SELECT pr.*, c.first_name, c.paternal_surname FROM product_reviews pr JOIN customers c ON c.id = pr.customer_id WHERE pr.id = $1",
    [rows[0].id]
  );
  res.status(201).json(mapProductReview(withName[0]));
});

app.get("/api/products/:id", async (req, res) => {
  const isAdmin = isAuthenticated(req);
  const { rows } = await pool.query(`${PRODUCTS_SELECT} WHERE p.id = $1`, [Number(req.params.id)]);
  if (rows.length === 0 || (!isAdmin && !rows[0].visible)) return res.status(404).json({ error: "Producto no encontrado" });
  res.json(mapProduct(rows[0], isAdmin));
});

app.post("/api/products", requireAuth, async (req, res) => {
  const { name, price, categories, description, image, colors, code, brand, photos, videos, extraDescription, sortOrder, cost, visible } = req.body;
  const mediaError = validateMedia(photos, videos);
  if (mediaError) return res.status(400).json({ error: mediaError });
  const colorsError = validateColors(colors);
  if (colorsError) return res.status(400).json({ error: colorsError });
  if (!Array.isArray(categories) || categories.length === 0 || categories.some((c) => !c?.trim())) {
    return res.status(400).json({ error: "Elige al menos una categoría" });
  }
  const { rows } = await pool.query("SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM products");
  const id = rows[0].next_id;
  const brandId = await getOrCreateBrandId(brand);
  for (const c of categories) await ensureCategoryExists(c);
  const { rows: inserted } = await pool.query(
    `INSERT INTO products (id, name, price, categories, description, image, colors, code, brand_id, photos, videos, extra_description, sort_order, cost, visible)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
    [
      id, name, price, JSON.stringify(categories), description ?? "", image ?? "", JSON.stringify(colors ?? []), code ?? null,
      brandId, JSON.stringify(photos ?? []), JSON.stringify(videos ?? []), extraDescription ?? "",
      Number.isFinite(sortOrder) ? sortOrder : id, Number.isFinite(cost) ? cost : null, visible !== false,
    ]
  );
  const { rows: fetched } = await pool.query(`${PRODUCTS_SELECT} WHERE p.id = $1`, [inserted[0].id]);
  res.status(201).json(mapProduct(fetched[0], true));
});

app.put("/api/products/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { name, price, categories, description, image, colors, code, brand, photos, videos, extraDescription, sortOrder, cost, visible } = req.body;
  const mediaError = validateMedia(photos, videos);
  if (mediaError) return res.status(400).json({ error: mediaError });
  const colorsError = validateColors(colors);
  if (colorsError) return res.status(400).json({ error: colorsError });
  if (!Array.isArray(categories) || categories.length === 0 || categories.some((c) => !c?.trim())) {
    return res.status(400).json({ error: "Elige al menos una categoría" });
  }
  const brandId = await getOrCreateBrandId(brand);
  for (const c of categories) await ensureCategoryExists(c);
  const { rows } = await pool.query(
    `UPDATE products SET name = $1, price = $2, categories = $3, description = $4, image = $5, colors = $6, code = $7, brand_id = $8, photos = $9, videos = $10, extra_description = $11, sort_order = $12, cost = $13, visible = $15
     WHERE id = $14 RETURNING id`,
    [
      name, price, JSON.stringify(categories), description ?? "", image ?? "", JSON.stringify(colors ?? []), code ?? null,
      brandId, JSON.stringify(photos ?? []), JSON.stringify(videos ?? []), extraDescription ?? "",
      Number.isFinite(sortOrder) ? sortOrder : id, Number.isFinite(cost) ? cost : null, id, visible !== false,
    ]
  );
  if (rows.length === 0) return res.status(404).json({ error: "Producto no encontrado" });
  const { rows: fetched } = await pool.query(`${PRODUCTS_SELECT} WHERE p.id = $1`, [id]);
  res.json(mapProduct(fetched[0], true));
});

app.delete("/api/products/:id", requireAuth, async (req, res) => {
  const { rowCount } = await pool.query("DELETE FROM products WHERE id = $1", [Number(req.params.id)]);
  if (rowCount === 0) return res.status(404).json({ error: "Producto no encontrado" });
  res.status(204).end();
});

const mapPayment = (p) => ({
  id: p.id,
  orderId: p.order_id,
  amount: Number(p.amount),
  source: p.source,
  operationNumber: p.operation_number,
  proofImage: p.proof_image,
  registeredBy: p.registered_by,
  createdAt: p.created_at,
});

const mapOrder = (order, items, payments = []) => ({
  id: order.id,
  customerId: order.customer_id,
  sellerId: order.seller_id,
  type: order.type,
  status: order.status,
  chargeType: order.charge_type,
  receiptImage: order.receipt_image,
  trackingCode: order.tracking_code,
  warehouseLocation: order.warehouse_location,
  separationDeadline: order.separation_deadline,
  total: Number(order.total),
  createdAt: order.created_at,
  items: items.map((i) => ({
    id: i.id,
    productId: i.product_id,
    serviceId: i.service_id,
    productName: i.product_name,
    productCode: i.product_code,
    colorName: i.color_name,
    unitPrice: Number(i.unit_price),
    quantity: i.quantity,
    discount: Number(i.discount),
    subtotal: Number(i.subtotal),
  })),
  payments: payments.map(mapPayment),
});

// Perú no observa horario de verano (offset fijo UTC-5), así que basta con
// restar 5h para ubicar cualquier instante en su día calendario limeño.
// Se usa para que "N días" de separación/alerta se cuenten por día
// calendario y no por horas exactas transcurridas (un pago a las 11pm y
// otro a las 6am del día siguiente no deberían contar como "un día"
// distinto solo por unas horas de diferencia).
const LIMA_OFFSET_MS = 5 * 60 * 60 * 1000;
const limaCalendarDayStart = (date) => {
  const shifted = new Date(date.getTime() - LIMA_OFFSET_MS);
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) + LIMA_OFFSET_MS);
};

const validatePaymentInput = ({ amount, source, proofImage, date }) => {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    throw new Error("El monto del pago es inválido");
  }
  if (!source?.trim()) {
    throw new Error("Selecciona el medio de pago");
  }
  if (!proofImage?.trim()) {
    throw new Error("Sube la captura del pago");
  }
  if (date !== undefined && date !== "" && Number.isNaN(new Date(date).getTime())) {
    throw new Error("La fecha del pago es inválida");
  }
};

// Estados donde un pago nuevo no debe tocar el status del pedido: ya salió
// del ciclo de pagos (Listo para delivery/Entregado a delivery, ej. un pago
// tardío o una corrección) o lo maneja otra lógica aparte (acumulación, ver
// recomputeOrderStatusForTotal más abajo).
const PAYMENT_UNTOUCHED_STATUSES = ["Listo para delivery", "Entregado a delivery"];

// Inserta el pago y recalcula el estado del pedido sumando TODOS los pagos
// ya registrados contra el total: si lo cubre pasa a "Pendiente de envío",
// si no a "Separación" (con un plazo de separationDays días calendario para
// cancelar — configurable en Admin > Configuración — que se fija solo la
// primera vez que entra a ese estado). Si el pedido ya estaba "Separado en
// almacén" y el pago todavía no alcanza a cubrirlo, se queda ahí (no se
// resetea a "Separación" a secas, perdiendo que ya se apartó físicamente).
// No abre su propia transacción: el caller decide el alcance — sola
// (registerPaymentTx) o junto con la creación del pedido, en la misma
// transacción, cuando el pago se carga al mismo tiempo que los productos.
const applyPayment = async (
  client,
  orderId,
  total,
  currentDeadline,
  currentStatus,
  { amount, source, proofImage, registeredBy, date, operationNumber },
  separationDays,
  chargeType
) => {
  // "date" llega como fecha sin hora ("YYYY-MM-DD", del selector de fecha
  // del formulario) pensada como día calendario en Lima. new Date(date) a
  // secas la interpreta como medianoche UTC, que en Lima (UTC-5) todavía es
  // la noche del día anterior — por eso se fija explícitamente el offset
  // de Lima acá, para que el día quede donde el usuario lo eligió.
  const paidAt = date ? new Date(`${date}T00:00:00-05:00`) : new Date();
  await client.query(
    `INSERT INTO payments (order_id, amount, source, proof_image, registered_by, created_at, operation_number)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [orderId, amount, source.trim(), proofImage.trim(), registeredBy, paidAt, (operationNumber ?? "").trim()]
  );
  const { rows: paidRows } = await client.query(
    "SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE order_id = $1",
    [orderId]
  );
  const paid = Number(paidRows[0].paid);
  const untouched = PAYMENT_UNTOUCHED_STATUSES.includes(currentStatus) || currentStatus === ACCUMULATING_STATUS;
  // Contraentrega no necesita estar pagado del todo para pasar a "Pendiente
  // de envío" (se cobra el saldo recién al entregar) — mismo criterio que
  // recomputeOrderStatusForTotal, usado al editar descuento/cantidad.
  const stillFullyPaid = paid >= total || chargeType === "Contraentrega";
  const status = untouched
    ? currentStatus
    : stillFullyPaid
      ? "Pendiente de envío"
      : currentStatus === "Separado en almacén"
        ? "Separado en almacén"
        : "Separación";
  // El plazo se cuenta desde el día calendario del pago (no desde que se
  // registró en el sistema ni desde su hora exacta), así que si el pago se
  // carga con una fecha pasada, el plazo también arranca desde ese día y no
  // desde "ahora".
  const separationDeadline =
    status === "Separación" || status === "Separado en almacén"
      ? currentDeadline ?? new Date(limaCalendarDayStart(paidAt).getTime() + separationDays * 24 * 60 * 60 * 1000)
      : currentDeadline;
  await client.query("UPDATE orders SET status = $1, separation_deadline = $2 WHERE id = $3", [status, separationDeadline, orderId]);
  return { status, separationDeadline };
};

// Abre su propia transacción con FOR UPDATE sobre el pedido (para que dos
// pagos registrados a la vez no se pisen el estado calculado el uno al
// otro) y aplica applyPayment. Usada para agregar un pago a un pedido que
// ya existe (panel admin, o un pago adicional desde el link público).
const registerPaymentTx = async (orderId, paymentData) => {
  const settings = await getSettings();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: orderRows } = await client.query(
      "SELECT id, total, status, charge_type, separation_deadline FROM orders WHERE id = $1 FOR UPDATE",
      [orderId]
    );
    if (orderRows.length === 0) {
      throw new Error("El pedido no existe");
    }
    const order = orderRows[0];
    await applyPayment(client, orderId, Number(order.total), order.separation_deadline, order.status, paymentData, settings.separationDays, order.charge_type);

    const { rows: updatedRows } = await client.query("SELECT * FROM orders WHERE id = $1", [orderId]);
    const { rows: itemRows } = await client.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [orderId]);
    const { rows: paymentRows } = await client.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [orderId]);

    await client.query("COMMIT");
    return mapOrder(updatedRows[0], itemRows, paymentRows);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
};

// Credenciales del Back Office de Izipay (plataforma Lyra "Micuentaweb").
// Mismo endpoint para test y producción — el ambiente lo determina qué par
// de credenciales se usa acá, no la URL.
const IZIPAY_USERNAME = process.env.IZIPAY_USERNAME;
const IZIPAY_PASSWORD = process.env.IZIPAY_PASSWORD;
const IZIPAY_PUBLIC_KEY = process.env.IZIPAY_PUBLIC_KEY;
// IZIPAY_HMAC_KEY (HMACSHA256 del Back Office) no se usa server-side en
// este flujo: la respuesta que recibe el navegador no es la fuente de
// verdad (el IPN, validado con PASSWORD, sí lo es) — se documenta en
// .env.example por si más adelante hace falta validar esa respuesta también.
const IZIPAY_API_URL = "https://api.micuentaweb.pe/api-payment/V4/Charge/CreatePayment";
const IZIPAY_ORDER_GET_URL = "https://api.micuentaweb.pe/api-payment/V4/Order/Get";

// Aplica un pago de Izipay de forma idempotente (por operationNumber) — la
// usan tanto el IPN como reconcileIzipayOrder (la consulta directa de
// respaldo). Devuelve true si el pago quedó aplicado (o ya lo estaba antes).
const recordIzipayPayment = async (orderId, operationNumber) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: orderRows } = await client.query(
      "SELECT id, total, status, charge_type, separation_deadline FROM orders WHERE id = $1 FOR UPDATE",
      [orderId]
    );
    if (orderRows.length === 0) {
      await client.query("ROLLBACK");
      return false;
    }
    if (operationNumber) {
      const { rows: dupeRows } = await client.query(
        "SELECT 1 FROM payments WHERE order_id = $1 AND operation_number = $2",
        [orderId, operationNumber]
      );
      if (dupeRows.length > 0) {
        await client.query("COMMIT");
        return true;
      }
    }
    const order = orderRows[0];
    const { rows: paidRows } = await client.query("SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE order_id = $1", [orderId]);
    const remaining = Number(order.total) - Number(paidRows[0].paid);
    if (remaining > 0) {
      const settings = await getSettings();
      await applyPayment(
        client,
        orderId,
        Number(order.total),
        order.separation_deadline,
        order.status,
        { amount: remaining, source: "Tarjeta (Izipay)", proofImage: "", registeredBy: "Izipay (automático)", operationNumber },
        settings.separationDays,
        order.charge_type
      );
    }
    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Izipay: error registrando el pago:", err);
    return false;
  } finally {
    client.release();
  }
};

// Respaldo del IPN: le pregunta directamente a Izipay si el pedido ya se
// pagó (Order/Get). No necesita URL pública porque la llamada sale hacia
// afuera desde nuestro servidor — sirve para probar en localhost (donde
// Izipay nunca podría alcanzarnos con el IPN) y como red de seguridad en
// producción si el IPN se demora o se pierde.
const reconcileIzipayOrder = async (orderId) => {
  if (!IZIPAY_USERNAME || !IZIPAY_PASSWORD) return;
  try {
    const auth = Buffer.from(`${IZIPAY_USERNAME}:${IZIPAY_PASSWORD}`).toString("base64");
    const response = await fetch(IZIPAY_ORDER_GET_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Basic ${auth}` },
      body: JSON.stringify({ orderId: String(orderId) }),
    });
    const body = await response.json();
    if (body.status !== "SUCCESS") return;
    const paidTransaction = (body.answer?.transactions ?? []).find((t) => t.status === "PAID");
    if (!paidTransaction) return;
    await recordIzipayPayment(orderId, paidTransaction.uuid);
  } catch (err) {
    console.error("Izipay: no se pudo consultar Order/Get:", err);
  }
};

// Pide un formToken para cargar el formulario de pago con tarjeta en el
// checkout. Cobra exactamente el saldo pendiente del pedido (nunca un monto
// que mande el cliente) — así no importa si el navegador manipula el pedido.
app.post("/api/izipay/formtoken", async (req, res) => {
  const orderId = Number(req.body.orderId);
  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  if (!IZIPAY_USERNAME || !IZIPAY_PASSWORD || !IZIPAY_PUBLIC_KEY) {
    return res.status(500).json({ error: "Los pagos con tarjeta todavía no están configurados" });
  }
  const { rows: orderRows } = await pool.query("SELECT id, total FROM orders WHERE id = $1", [orderId]);
  if (orderRows.length === 0) {
    return res.status(404).json({ error: "Pedido no encontrado" });
  }
  const { rows: paidRows } = await pool.query("SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE order_id = $1", [orderId]);
  const remaining = Number(orderRows[0].total) - Number(paidRows[0].paid);
  if (remaining <= 0) {
    return res.status(400).json({ error: "Este pedido ya está pagado" });
  }
  try {
    const auth = Buffer.from(`${IZIPAY_USERNAME}:${IZIPAY_PASSWORD}`).toString("base64");
    const response = await fetch(IZIPAY_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Basic ${auth}` },
      body: JSON.stringify({
        // Izipay recibe el monto en la unidad menor de la moneda (céntimos).
        amount: Math.round(remaining * 100),
        currency: "PEN",
        orderId: String(orderId),
        // No se guarda correo de cliente (se quitó de esa tabla hace
        // tiempo) — Izipay igual pide uno sintáctico, no se usa para nada.
        customer: { email: `pedido-${orderId}@chicbags.pe` },
      }),
    });
    const body = await response.json();
    if (body.status !== "SUCCESS") {
      console.error("Izipay CreatePayment respondió con error:", body);
      return res.status(502).json({ error: "No se pudo iniciar el pago con tarjeta" });
    }
    res.json({ formToken: body.answer.formToken, publicKey: IZIPAY_PUBLIC_KEY, merchantCode: IZIPAY_USERNAME });
  } catch (err) {
    console.error("Izipay CreatePayment falló:", err);
    res.status(502).json({ error: "No se pudo conectar con la pasarela de pago" });
  }
});

// Notificación server-to-server de Izipay (IPN) — es la fuente de verdad
// real del pago, a diferencia de la respuesta que recibe el navegador (que
// se puede perder si el cliente cierra la pestaña antes de tiempo). Izipay
// reintenta hasta recibir 200, así que siempre se responde 200 una vez que
// la firma es válida, aunque no haya nada que hacer (pago no aprobado, o ya
// procesado antes).
app.post("/api/izipay/ipn", async (req, res) => {
  const answer = req.body["kr-answer"];
  const hash = req.body["kr-hash"];
  if (!answer || !hash || !IZIPAY_PASSWORD) {
    return res.status(400).json({ error: "Notificación inválida" });
  }
  // Para el IPN la firma se valida con PASSWORD (no con HMACSHA256, esa es
  // solo para la respuesta que recibe el navegador).
  const expectedHash = createHmac("sha256", IZIPAY_PASSWORD).update(answer).digest("hex");
  if (expectedHash !== hash) {
    console.error("Izipay IPN: firma inválida");
    return res.status(400).json({ error: "Firma inválida" });
  }
  let parsed;
  try {
    parsed = JSON.parse(answer);
  } catch {
    return res.status(400).json({ error: "kr-answer no es JSON válido" });
  }
  if (parsed.orderStatus !== "PAID") {
    return res.status(200).json({ received: true });
  }
  const orderId = Number(parsed.orderDetails?.orderId ?? parsed.orderId);
  const operationNumber = String(
    parsed.transactions?.[0]?.uuid ?? parsed.transactions?.[0]?.transactionId ?? parsed.orderCycle ?? ""
  );
  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: "orderId inválido en la notificación" });
  }
  const applied = await recordIzipayPayment(orderId, operationNumber);
  if (!applied) return res.status(404).json({ error: "Pedido no encontrado" });
  res.status(200).json({ received: true });
});

// Estado mínimo de un pedido, sin datos del cliente (el id es adivinable) —
// lo usa el checkout para confirmar un pago con tarjeta después de que
// Izipay redirige de vuelta. Si todavía no figura pagado, de paso consulta
// a Izipay directamente (reconcileIzipayOrder) — así funciona aunque el IPN
// nunca pueda llegarnos (ej. probando en localhost).
app.get("/api/orders/:id/status", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  const { rows } = await pool.query("SELECT id, status, total FROM orders WHERE id = $1", [id]);
  if (rows.length === 0) {
    return res.status(404).json({ error: "Pedido no encontrado" });
  }
  let paidRows = (await pool.query("SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE order_id = $1", [id])).rows;
  if (Number(paidRows[0].paid) < Number(rows[0].total)) {
    await reconcileIzipayOrder(id);
    paidRows = (await pool.query("SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE order_id = $1", [id])).rows;
  }
  res.json({ id: rows[0].id, status: rows[0].status, total: Number(rows[0].total), paid: Number(paidRows[0].paid) });
});

// Reusa LIMA_OFFSET_MS (definido más arriba) para agrupar pedidos por
// día/mes calendario de Lima en vez del día/mes UTC del servidor.
const toLimaDate = (d) => new Date(d.getTime() - LIMA_OFFSET_MS);
const pad2 = (n) => String(n).padStart(2, "0");
const limaMonthKey = (d) => {
  const lima = toLimaDate(d);
  return `${lima.getUTCFullYear()}-${pad2(lima.getUTCMonth() + 1)}`;
};
const limaDayKey = (d) => {
  const lima = toLimaDate(d);
  return `${lima.getUTCFullYear()}-${pad2(lima.getUTCMonth() + 1)}-${pad2(lima.getUTCDate())}`;
};

// Evolución de ventas por mes (últimos 12 meses calendario de Lima,
// incluido el actual) — "venta" es el total del pedido a la fecha en que
// se registró, sin importar si ya está pagado del todo o sigue en
// Separación; no hay estado "Cancelado" en este sistema (un pedido que se
// cancela se elimina), así que no hace falta excluir nada.
app.get("/api/dashboard/monthly-sales", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT created_at, total FROM orders WHERE created_at >= now() - interval '400 days'");
  const totalsByMonth = new Map();
  for (const row of rows) {
    const key = limaMonthKey(new Date(row.created_at));
    totalsByMonth.set(key, (totalsByMonth.get(key) ?? 0) + Number(row.total));
  }
  const nowLima = toLimaDate(new Date());
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(nowLima.getUTCFullYear(), nowLima.getUTCMonth() - i, 1));
    const key = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`;
    months.push({ month: key, total: totalsByMonth.get(key) ?? 0 });
  }
  res.json(months);
});

// Ventas diarias por vendedor (últimos 30 días calendario de Lima,
// incluido el hoy) — incluye a todo vendedor activo, aunque no haya
// vendido nada en el período (justamente para que se note quién no está
// vendiendo).
app.get("/api/dashboard/daily-sales-by-seller", requireAuth, async (req, res) => {
  const { rows: sellers } = await pool.query("SELECT id, username FROM users WHERE role = 'Vendedor' ORDER BY username");
  const { rows: orderRows } = await pool.query(
    "SELECT created_at, total, seller_id FROM orders WHERE created_at >= now() - interval '32 days'"
  );
  const totalsByDay = new Map();
  for (const row of orderRows) {
    const dayKey = limaDayKey(new Date(row.created_at));
    if (!totalsByDay.has(dayKey)) totalsByDay.set(dayKey, new Map());
    const dayMap = totalsByDay.get(dayKey);
    dayMap.set(row.seller_id, (dayMap.get(row.seller_id) ?? 0) + Number(row.total));
  }
  const nowLima = toLimaDate(new Date());
  const days = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(Date.UTC(nowLima.getUTCFullYear(), nowLima.getUTCMonth(), nowLima.getUTCDate() - i));
    const dayKey = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    const dayMap = totalsByDay.get(dayKey);
    const totals = {};
    for (const seller of sellers) totals[seller.id] = dayMap?.get(seller.id) ?? 0;
    days.push({ date: dayKey, totals });
  }
  res.json({ sellers: sellers.map((s) => ({ id: s.id, username: s.username })), days });
});

// Crédito fiscal (IGV de compras, acumulado corriendo desde el inicio) vs
// IGV declarado en boletas (por mes, sin acumular) — reporte mensual
// estándar de crédito fiscal vs débito fiscal.
//
// purchase_date se guarda en UTC medianoche (fecha calendario pura, ver el
// comentario de la tabla purchases en db.js) — se agrupa leyendo el mes
// directo en UTC, sin restar el offset de Lima (mismo criterio con el que
// ya se lee/muestra en el resto del panel). sunat_boletas.sent_at en
// cambio es un instante real (cuándo SUNAT aceptó el comprobante), así que
// sí se agrupa con limaMonthKey.
//
// El acumulado de compras NO se limita a los últimos 12 meses: es un saldo
// corriente desde el inicio, así que la primera barra mostrada ya debe
// reflejar todo lo acumulado antes de la ventana visible, no arrancar de
// cero como si el negocio recién empezara.
app.get("/api/dashboard/igv-comparison", requireAuth, async (req, res) => {
  const { rows: purchaseRows } = await pool.query("SELECT purchase_date, igv FROM purchases ORDER BY purchase_date ASC");
  const creditByMonth = new Map();
  for (const row of purchaseRows) {
    const d = new Date(row.purchase_date);
    const key = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`;
    creditByMonth.set(key, (creditByMonth.get(key) ?? 0) + Number(row.igv));
  }

  const { rows: boletaRows } = await pool.query(
    `SELECT sent_at, igv FROM sunat_boletas
     WHERE status IN ('aceptado', 'aceptado_con_observaciones') AND sent_at >= now() - interval '400 days'`
  );
  const igvByMonth = new Map();
  for (const row of boletaRows) {
    const key = limaMonthKey(new Date(row.sent_at));
    igvByMonth.set(key, (igvByMonth.get(key) ?? 0) + Number(row.igv));
  }

  const nowLima = toLimaDate(new Date());
  const shownKeys = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(nowLima.getUTCFullYear(), nowLima.getUTCMonth() - i, 1));
    shownKeys.push(`${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`);
  }
  const earliestShown = shownKeys[0];

  let running = 0;
  for (const [key, igv] of creditByMonth) {
    if (key < earliestShown) running += igv;
  }

  const months = shownKeys.map((key) => {
    running += creditByMonth.get(key) ?? 0;
    return { month: key, creditoFiscalAcumulado: running, igvDeclarado: igvByMonth.get(key) ?? 0 };
  });
  res.json(months);
});

// Cantidad de productos vendidos y monto vendido, por departamento del
// cliente — todo el histórico, todo el catálogo (sin filtrar por
// categoría, a pedido explícito). Excluye ítems de servicio
// (product_id IS NULL, ej. delivery) — no son "productos vendidos".
app.get("/api/dashboard/sales-by-department", requireAuth, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT c.department, SUM(oi.quantity) AS quantity, SUM(oi.subtotal) AS amount
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    JOIN customers c ON c.id = o.customer_id
    WHERE oi.product_id IS NOT NULL
    GROUP BY c.department
    ORDER BY amount DESC
  `);
  res.json(rows.map((r) => ({ department: r.department, quantity: Number(r.quantity), amount: Number(r.amount) })));
});

app.get("/api/orders", requireAuth, async (req, res) => {
  // Los items y los pagos se agregan cada uno en su propio subquery LATERAL
  // (en vez de un solo LEFT JOIN a las dos tablas) para que uno no multiplique
  // las filas del otro: un pedido con 3 items y 2 pagos daría 6 filas si se
  // unieran directamente, duplicando cada item y cada pago.
  const { rows } = await pool.query(`
    SELECT
      o.id, o.customer_id, o.seller_id, o.type, o.status, o.charge_type, o.receipt_image, o.tracking_code,
      o.warehouse_location, o.separation_deadline, o.total, o.created_at,
      c.first_name, c.paternal_surname, c.maternal_surname, c.document_type, c.document_number, c.mobile,
      c.department, c.province, c.district, c.delivery_type, c.delivery_mode, c.agency, c.address,
      c.different_receiver, c.receiver_document_type, c.receiver_document_number, c.receiver_first_name,
      c.receiver_paternal_surname, c.receiver_maternal_surname, c.receiver_mobile,
      u.username AS seller_username,
      COALESCE(items.items, '[]') AS items,
      COALESCE(payments.payments, '[]') AS payments,
      boleta.boleta
    FROM orders o
    JOIN customers c ON c.id = o.customer_id
    LEFT JOIN users u ON u.id = o.seller_id
    LEFT JOIN LATERAL (
      SELECT json_build_object(
        'id', b.id, 'serie', b.serie, 'correlativo', b.correlativo, 'status', b.status,
        'sunatResponseCode', b.sunat_response_code, 'sunatResponseDescription', b.sunat_response_description,
        'errorMessage', b.error_message, 'driveFileId', NULLIF(b.drive_file_id, ''), 'createdAt', b.created_at
      ) AS boleta
      FROM sunat_boletas b WHERE b.order_id = o.id ORDER BY b.id DESC LIMIT 1
    ) boleta ON true
    LEFT JOIN LATERAL (
      SELECT json_agg(
        json_build_object(
          'id', oi.id, 'productId', oi.product_id, 'serviceId', oi.service_id, 'productName', oi.product_name,
          'productCode', oi.product_code, 'colorName', oi.color_name, 'unitPrice', oi.unit_price,
          'quantity', oi.quantity, 'discount', oi.discount, 'subtotal', oi.subtotal
        ) ORDER BY oi.id
      ) AS items
      FROM order_items oi WHERE oi.order_id = o.id
    ) items ON true
    LEFT JOIN LATERAL (
      SELECT json_agg(
        json_build_object(
          'id', p.id, 'orderId', p.order_id, 'amount', p.amount, 'source', p.source,
          'operationNumber', p.operation_number, 'proofImage', p.proof_image,
          'registeredBy', p.registered_by, 'createdAt', p.created_at
        ) ORDER BY p.id
      ) AS payments
      FROM payments p WHERE p.order_id = o.id
    ) payments ON true
    ORDER BY o.id DESC
  `);
  res.json(
    rows.map((row) => ({
      id: row.id,
      customerId: row.customer_id,
      customerName: [row.first_name, row.paternal_surname, row.maternal_surname].filter(Boolean).join(" "),
      customerDocument: `${row.document_type} ${row.document_number}`,
      customerDocumentType: row.document_type,
      customerDocumentNumber: row.document_number,
      customerMobile: row.mobile,
      customerDepartment: row.department,
      customerProvince: row.province,
      customerDistrict: row.district,
      customerDeliveryType: row.delivery_type,
      customerDeliveryMode: row.delivery_mode,
      customerAgency: row.agency,
      customerAddress: row.address,
      customerDifferentReceiver: row.different_receiver,
      customerReceiverDocumentType: row.receiver_document_type,
      customerReceiverDocumentNumber: row.receiver_document_number,
      customerReceiverName: [row.receiver_first_name, row.receiver_paternal_surname, row.receiver_maternal_surname]
        .filter(Boolean)
        .join(" "),
      customerReceiverMobile: row.receiver_mobile,
      sellerId: row.seller_id,
      sellerName: row.seller_username ?? "",
      type: row.type,
      status: row.status,
      chargeType: row.charge_type,
      receiptImage: row.receipt_image,
      trackingCode: row.tracking_code,
      warehouseLocation: row.warehouse_location,
      separationDeadline: row.separation_deadline,
      total: Number(row.total),
      createdAt: row.created_at,
      items: row.items.map((i) => ({
        ...i,
        unitPrice: Number(i.unitPrice),
        discount: Number(i.discount),
        subtotal: Number(i.subtotal),
      })),
      payments: row.payments.map((p) => ({ ...p, amount: Number(p.amount) })),
      boleta: row.boleta,
    }))
  );
});

// dd/mm/yyyy en hora de Perú (UTC-5), sin importar en qué huso horario
// corra el servidor (Render suele correr en UTC) — arma la fecha a mano
// con los "parts" de Intl en vez de confiar en su padding de 2 dígitos,
// que no siempre está disponible según qué tan completos sean los datos
// de localización instalados.
const formatPeruDate = (date) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Lima",
    day: "numeric",
    month: "numeric",
    year: "numeric",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("day").padStart(2, "0")}/${get("month").padStart(2, "0")}/${get("year")}`;
};

const PITAYA_HEADER_ROW = [
  "FECHA DE COMPRA", "ESTADO", "CODIGO", "Monto", "SITUACIÓN DE PAGO", "NOMBRE", "CELULAR",
  "PRODUCTO", "FECHA DE ENTREGA", "DIRECCIÓN", "DISTRITO ", "MAPS",
];

// Arma el Excel a partir de filas ya guardadas en shipments — tanto para una
// generación nueva como para volver a descargar una vieja, siempre el mismo
// contenido (el código sale del id de shipments, no se recalcula).
const buildPitayaWorkbook = async (shipmentRows) => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Pitaya");
  sheet.addRow(PITAYA_HEADER_ROW);
  for (const s of shipmentRows) {
    sheet.addRow([
      s.fecha_compra,
      "Nuevo",
      `E${String(s.id).padStart(7, "0")}`,
      Number(s.monto),
      s.situacion_pago,
      s.nombre,
      s.celular,
      s.producto,
      s.fecha_entrega,
      s.direccion,
      s.distrito,
      s.maps,
    ]);
  }
  return workbook.xlsx.writeBuffer();
};

// Genera un reporte NUEVO para el motorizado Pitaya: toma los pedidos
// Motorizado Delivery en Pendiente de envío o Listo para delivery que
// todavía no salieron en ningún reporte anterior (shipments), los deja
// asentados (report_generations + shipments, con su código secuencial) y
// devuelve el Excel. Si se vuelve a generar después, esos mismos pedidos ya
// no van a aparecer de nuevo.
app.post("/api/pitaya-reports", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`
      SELECT
        o.id, o.total, o.charge_type, o.created_at,
        c.first_name, c.paternal_surname, c.maternal_surname, c.mobile, c.address, c.district,
        c.location_lat, c.location_lng,
        COALESCE(payments.payments, '[]') AS payments,
        EXISTS (
          SELECT 1 FROM order_items oi
          JOIN services sv ON sv.id = oi.service_id
          WHERE oi.order_id = o.id AND sv.name ILIKE '%pitaya%'
        ) AS has_pitaya_service
      FROM orders o
      JOIN customers c ON c.id = o.customer_id
      LEFT JOIN LATERAL (
        SELECT json_agg(json_build_object('amount', p.amount, 'source', p.source) ORDER BY p.id) AS payments
        FROM payments p WHERE p.order_id = o.id
      ) payments ON true
      WHERE o.status IN ('Pendiente de envío', 'Listo para delivery') AND c.delivery_type = 'Motorizado Delivery'
        AND o.id NOT IN (SELECT order_id FROM shipments)
      ORDER BY o.id
    `);

    const todayStr = formatPeruDate(new Date());
    const fileName = `Reporte Chic Bags_${todayStr.replaceAll("/", "")}.xlsx`;

    const { rows: reportRows } = await client.query(
      "INSERT INTO report_generations (report_name, file_name) VALUES ($1, $2) RETURNING *",
      ["Pitaya", fileName]
    );
    const report = reportRows[0];

    const shipmentRows = [];
    for (const row of rows) {
      const paid = row.payments.reduce((sum, p) => sum + Number(p.amount), 0);
      const remaining = Number(row.total) - paid;
      const pendingCod = row.charge_type === "Contraentrega" && remaining > 0;
      // Si ya no hay nada que cobrarle al cliente pero el pedido lleva un
      // servicio de Pitaya (la tarifa del motorizado, que Pitaya cobra
      // aparte), el monto a reportar es 0 y la situación queda pendiente —
      // no se le pide nada de la mercadería, pero sí falta su tarifa.
      const nothingToCharge = remaining <= 0;
      const monto = nothingToCharge && row.has_pitaya_service ? 0 : pendingCod ? remaining : Number(row.total);
      const situacionPago = nothingToCharge && row.has_pitaya_service ? "PENDIENTE" : "YAPE";
      const nombre = [row.first_name, row.paternal_surname, row.maternal_surname].filter(Boolean).join(" ");
      const maps =
        row.location_lat != null && row.location_lng != null
          ? `https://www.google.com/maps?q=${row.location_lat},${row.location_lng}`
          : "";
      const { rows: inserted } = await client.query(
        `INSERT INTO shipments (order_id, report_id, fecha_compra, monto, situacion_pago, nombre, celular, producto, fecha_entrega, direccion, distrito, maps)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
        [row.id, report.id, formatPeruDate(row.created_at), monto, situacionPago, nombre, row.mobile, "CARTERA", todayStr, row.address, row.district, maps]
      );
      shipmentRows.push(inserted[0]);
    }

    await client.query("COMMIT");

    const buffer = await buildPitayaWorkbook(shipmentRows);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Historial de generaciones del reporte Pitaya (sin el archivo, solo la
// lista) — para poder volver a descargar una de más atrás.
app.get("/api/pitaya-reports", requireAuth, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT r.id, r.report_name, r.file_name, r.created_at, COUNT(s.id)::int AS row_count
    FROM report_generations r
    LEFT JOIN shipments s ON s.report_id = r.id
    GROUP BY r.id
    ORDER BY r.id DESC
  `);
  res.json(
    rows.map((r) => ({
      id: r.id,
      reportName: r.report_name,
      fileName: r.file_name,
      createdAt: r.created_at,
      rowCount: r.row_count,
    }))
  );
});

// Vuelve a armar el Excel de una generación ya hecha antes, a partir de las
// filas guardadas en ese momento (no vuelve a consultar los pedidos).
app.get("/api/pitaya-reports/:id/download", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Reporte inválido" });
  }
  const { rows: reportRows } = await pool.query("SELECT * FROM report_generations WHERE id = $1", [id]);
  if (reportRows.length === 0) return res.status(404).json({ error: "Reporte no encontrado" });
  const { rows: shipmentRows } = await pool.query("SELECT * FROM shipments WHERE report_id = $1 ORDER BY id", [id]);
  const buffer = await buildPitayaWorkbook(shipmentRows);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${reportRows[0].file_name}"`);
  res.send(Buffer.from(buffer));
});

// Elimina una generación del reporte Pitaya. Sus filas de shipments se
// borran solas por el ON DELETE CASCADE de su FK a report_generations —
// eso libera a esos pedidos para que vuelvan a salir en la próxima
// generación (la consulta de /pitaya-reports los excluye mientras sigan en
// shipments). No toca los pedidos en sí.
app.delete("/api/pitaya-reports/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Reporte inválido" });
  }
  const { rowCount } = await pool.query("DELETE FROM report_generations WHERE id = $1", [id]);
  if (rowCount === 0) return res.status(404).json({ error: "Reporte no encontrado" });
  res.status(204).end();
});

// Elimina un pedido desde el panel admin. Si es un pedido normal (no una
// Regularización, que nunca descontó stock), devuelve el stock de cada
// ítem a su producto y color antes de borrar — si el producto o el color
// ya no existen (se borró/renombró después), simplemente no hay a quién
// devolvérselo y se sigue de largo. order_items y payments se borran solos
// por el ON DELETE CASCADE de sus FK a orders.
app.delete("/api/orders/:id", requireAuth, async (req, res) => {
  const orderId = Number(req.params.id);
  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: orderRows } = await client.query("SELECT type FROM orders WHERE id = $1", [orderId]);
    if (orderRows.length === 0) {
      throw new Error("El pedido no existe");
    }

    if (orderRows[0].type === "Pedido") {
      const { rows: items } = await client.query(
        "SELECT product_id, color_name, quantity FROM order_items WHERE order_id = $1 AND product_id IS NOT NULL",
        [orderId]
      );
      for (const item of items) {
        const { rows: productRows } = await client.query("SELECT colors FROM products WHERE id = $1 FOR UPDATE", [item.product_id]);
        if (productRows.length === 0) continue;
        const colors = productRows[0].colors ?? [];
        const colorIndex = colors.findIndex((c) => c.name.trim() === item.color_name.trim());
        if (colorIndex === -1) continue;
        colors[colorIndex] = { ...colors[colorIndex], stock: colors[colorIndex].stock + item.quantity };
        await client.query("UPDATE products SET colors = $1 WHERE id = $2", [JSON.stringify(colors), item.product_id]);
      }
    }

    await client.query("DELETE FROM orders WHERE id = $1", [orderId]);

    await client.query("COMMIT");
    res.status(204).end();
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Libera un pedido con la bandera roja (plazo de separación vencido y
// saldo pendiente): a diferencia de eliminarlo, el pedido queda como
// registro histórico con status 'Liberado' — mismo bloque de devolución de
// stock que DELETE /api/orders/:id de arriba (solo para type 'Pedido'),
// pero sin borrar la fila.
app.put("/api/orders/:id/liberar", requireAuth, async (req, res) => {
  const orderId = Number(req.params.id);
  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: orderRows } = await client.query("SELECT type, status FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
    if (orderRows.length === 0) {
      throw new Error("El pedido no existe");
    }
    if (!["Separación", "Separado en almacén"].includes(orderRows[0].status)) {
      throw new Error("Solo se puede liberar un pedido en Separación o Separado en almacén");
    }

    if (orderRows[0].type === "Pedido") {
      const { rows: items } = await client.query(
        "SELECT product_id, color_name, quantity FROM order_items WHERE order_id = $1 AND product_id IS NOT NULL",
        [orderId]
      );
      for (const item of items) {
        const { rows: productRows } = await client.query("SELECT colors FROM products WHERE id = $1 FOR UPDATE", [item.product_id]);
        if (productRows.length === 0) continue;
        const colors = productRows[0].colors ?? [];
        const colorIndex = colors.findIndex((c) => c.name.trim() === item.color_name.trim());
        if (colorIndex === -1) continue;
        colors[colorIndex] = { ...colors[colorIndex], stock: colors[colorIndex].stock + item.quantity };
        await client.query("UPDATE products SET colors = $1 WHERE id = $2", [JSON.stringify(colors), item.product_id]);
      }
    }

    const { rows } = await client.query("UPDATE orders SET status = 'Liberado' WHERE id = $1 RETURNING *", [orderId]);
    await client.query("COMMIT");

    const { rows: itemRows } = await pool.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [orderId]);
    const { rows: paymentRows } = await pool.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [orderId]);
    res.json(mapOrder(rows[0], itemRows, paymentRows));
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Cambia el color de un ítem de un pedido, desde el panel admin. En un
// pedido normal ("Pedido") con producto de catálogo, ajusta el stock: le
// devuelve al color anterior lo que tenía descontado y le descuenta al
// color nuevo la misma cantidad (rechaza el cambio si no le alcanza el
// stock). En Regularización, o en ítems sin product_id (cargados a mano),
// solo cambia el texto — nunca tocaron stock, así que tampoco ahora.
app.put("/api/orders/:orderId/items/:itemId", requireAuth, async (req, res) => {
  const orderId = Number(req.params.orderId);
  const itemId = Number(req.params.itemId);
  const { colorName } = req.body;
  if (!Number.isInteger(orderId) || !Number.isInteger(itemId)) {
    return res.status(400).json({ error: "Pedido o ítem inválido" });
  }
  if (!colorName?.trim()) {
    return res.status(400).json({ error: "Selecciona un color" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: orderRows } = await client.query("SELECT type FROM orders WHERE id = $1", [orderId]);
    if (orderRows.length === 0) {
      throw new Error("El pedido no existe");
    }

    const { rows: itemRows } = await client.query(
      "SELECT id, product_id, color_name, quantity FROM order_items WHERE id = $1 AND order_id = $2",
      [itemId, orderId]
    );
    if (itemRows.length === 0) {
      throw new Error("El ítem no existe en este pedido");
    }
    const item = itemRows[0];
    const newColorName = colorName.trim();

    if (orderRows[0].type === "Pedido" && item.product_id !== null && newColorName !== item.color_name) {
      const { rows: productRows } = await client.query("SELECT colors FROM products WHERE id = $1 FOR UPDATE", [item.product_id]);
      if (productRows.length === 0) {
        throw new Error("El producto de este ítem ya no existe");
      }
      const colors = productRows[0].colors ?? [];
      // Se compara sin espacios de borde: nombres de color con un espacio de
      // más (typo al cargar el producto) no deberían impedir el cambio ni,
      // peor, hacer que el stock del color anterior no se devuelva.
      const newColorIndex = colors.findIndex((c) => c.name.trim() === newColorName);
      if (newColorIndex === -1) {
        throw new Error(`El producto ya no tiene el color "${newColorName}"`);
      }
      if (colors[newColorIndex].stock < item.quantity) {
        throw new Error(`No hay suficiente stock de "${newColorName}": quedan ${colors[newColorIndex].stock}`);
      }
      const oldColorIndex = colors.findIndex((c) => c.name.trim() === item.color_name.trim());
      if (oldColorIndex !== -1) {
        colors[oldColorIndex] = { ...colors[oldColorIndex], stock: colors[oldColorIndex].stock + item.quantity };
      }
      colors[newColorIndex] = { ...colors[newColorIndex], stock: colors[newColorIndex].stock - item.quantity };
      await client.query("UPDATE products SET colors = $1 WHERE id = $2", [JSON.stringify(colors), item.product_id]);
    }

    await client.query("UPDATE order_items SET color_name = $1 WHERE id = $2", [newColorName, itemId]);

    const { rows: finalOrderRows } = await client.query("SELECT * FROM orders WHERE id = $1", [orderId]);
    const { rows: finalItemRows } = await client.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [orderId]);
    const { rows: paymentRows } = await client.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [orderId]);

    await client.query("COMMIT");
    res.json(mapOrder(finalOrderRows[0], finalItemRows, paymentRows));
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Edita el descuento de un producto ya agregado a un pedido (no aplica a
// servicios, ahí lo editable es la cantidad, con /service más abajo).
// Recalcula el total y, si corresponde, el estado.
app.put("/api/orders/:orderId/items/:itemId/discount", requireAuth, async (req, res) => {
  const orderId = Number(req.params.orderId);
  const itemId = Number(req.params.itemId);
  const { discount } = req.body;
  if (!Number.isInteger(orderId) || !Number.isInteger(itemId)) {
    return res.status(400).json({ error: "Pedido o ítem inválido" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: orderRows } = await client.query(
      "SELECT id, total, status, charge_type, separation_deadline FROM orders WHERE id = $1 FOR UPDATE",
      [orderId]
    );
    if (orderRows.length === 0) {
      throw new Error("El pedido no existe");
    }
    const order = orderRows[0];

    const { rows: itemRows } = await client.query(
      "SELECT id, product_id, unit_price, quantity, subtotal FROM order_items WHERE id = $1 AND order_id = $2",
      [itemId, orderId]
    );
    if (itemRows.length === 0) {
      throw new Error("El ítem no existe en este pedido");
    }
    const item = itemRows[0];
    if (item.product_id === null) {
      throw new Error("Solo se puede editar el descuento de un producto");
    }

    const settings = await getSettings();
    const maxDiscount = settings.maxItemDiscountAdmin;
    const requestedDiscount = discount ?? 0;
    if (typeof requestedDiscount !== "number" || !Number.isFinite(requestedDiscount) || requestedDiscount < 0 || requestedDiscount > maxDiscount) {
      throw new Error(`El descuento por ítem no puede superar S/.${maxDiscount}`);
    }

    const unitPrice = Number(item.unit_price);
    const newDiscount = Math.min(requestedDiscount, unitPrice * item.quantity);
    const newSubtotal = unitPrice * item.quantity - newDiscount;
    const newTotal = Number(order.total) - Number(item.subtotal) + newSubtotal;

    await client.query("UPDATE order_items SET discount = $1, subtotal = $2 WHERE id = $3", [newDiscount, newSubtotal, itemId]);

    const { status: newStatus, separationDeadline: newDeadline } = await recomputeOrderStatusForTotal(client, orderId, newTotal, order, settings.separationDays);
    await client.query("UPDATE orders SET total = $1, status = $2, separation_deadline = $3 WHERE id = $4", [newTotal, newStatus, newDeadline, orderId]);

    const { rows: finalOrderRows } = await client.query("SELECT * FROM orders WHERE id = $1", [orderId]);
    const { rows: finalItemRows } = await client.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [orderId]);
    const { rows: paymentRows } = await client.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [orderId]);
    await client.query("COMMIT");
    res.json(mapOrder(finalOrderRows[0], finalItemRows, paymentRows));
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Edita la cantidad de un producto ya agregado a un pedido (no aplica a
// servicios, ahí lo editable es la cantidad con /service más arriba, que
// tiene su propia ruta porque un servicio no toca stock). En un pedido
// normal ("Pedido", no Regularización, que nunca descontó stock) ajusta el
// stock del color por la diferencia: si sube la cantidad descuenta stock
// (rechaza el cambio si no alcanza), si baja la devuelve. El descuento
// existente se recorta si ya no cabe en el nuevo subtotal.
app.put("/api/orders/:orderId/items/:itemId/quantity", requireAuth, async (req, res) => {
  const orderId = Number(req.params.orderId);
  const itemId = Number(req.params.itemId);
  const { quantity } = req.body;
  if (!Number.isInteger(orderId) || !Number.isInteger(itemId)) {
    return res.status(400).json({ error: "Pedido o ítem inválido" });
  }
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return res.status(400).json({ error: "Cantidad inválida" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: orderRows } = await client.query(
      "SELECT id, type, total, status, charge_type, separation_deadline FROM orders WHERE id = $1 FOR UPDATE",
      [orderId]
    );
    if (orderRows.length === 0) {
      throw new Error("El pedido no existe");
    }
    const order = orderRows[0];

    const { rows: itemRows } = await client.query(
      "SELECT id, product_id, service_id, color_name, unit_price, quantity, discount, subtotal FROM order_items WHERE id = $1 AND order_id = $2",
      [itemId, orderId]
    );
    if (itemRows.length === 0) {
      throw new Error("El ítem no existe en este pedido");
    }
    const item = itemRows[0];
    if (item.service_id !== null) {
      throw new Error("Para editar la cantidad de un servicio usa esa opción");
    }

    const delta = quantity - item.quantity;
    if (delta !== 0 && order.type === "Pedido" && item.product_id !== null) {
      const { rows: productRows } = await client.query("SELECT colors FROM products WHERE id = $1 FOR UPDATE", [item.product_id]);
      if (productRows.length === 0) {
        throw new Error("El producto de este ítem ya no existe");
      }
      const colors = productRows[0].colors ?? [];
      const colorIndex = colors.findIndex((c) => c.name.trim() === item.color_name.trim());
      if (colorIndex === -1) {
        throw new Error(`El producto ya no tiene el color "${item.color_name}"`);
      }
      if (delta > 0 && colors[colorIndex].stock < delta) {
        throw new Error(`No hay suficiente stock de "${item.color_name}": quedan ${colors[colorIndex].stock}`);
      }
      colors[colorIndex] = { ...colors[colorIndex], stock: colors[colorIndex].stock - delta };
      await client.query("UPDATE products SET colors = $1 WHERE id = $2", [JSON.stringify(colors), item.product_id]);
    }

    const unitPrice = Number(item.unit_price);
    const newDiscount = Math.min(Number(item.discount), unitPrice * quantity);
    const newSubtotal = unitPrice * quantity - newDiscount;
    const newTotal = Number(order.total) - Number(item.subtotal) + newSubtotal;

    await client.query("UPDATE order_items SET quantity = $1, discount = $2, subtotal = $3 WHERE id = $4", [quantity, newDiscount, newSubtotal, itemId]);

    const settings = await getSettings();
    const { status: newStatus, separationDeadline: newDeadline } = await recomputeOrderStatusForTotal(client, orderId, newTotal, order, settings.separationDays);
    await client.query("UPDATE orders SET total = $1, status = $2, separation_deadline = $3 WHERE id = $4", [newTotal, newStatus, newDeadline, orderId]);

    const { rows: finalOrderRows } = await client.query("SELECT * FROM orders WHERE id = $1", [orderId]);
    const { rows: finalItemRows } = await client.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [orderId]);
    const { rows: paymentRows } = await client.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [orderId]);
    await client.query("COMMIT");
    res.json(mapOrder(finalOrderRows[0], finalItemRows, paymentRows));
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Registro público de pedidos: fuera del panel admin. Valida el stock de
// cada producto/color dentro de una transacción (con FOR UPDATE para
// evitar que dos pedidos a la vez vendan el mismo stock), lo descuenta y
// recién ahí crea el pedido — si algo falla, no se descuenta nada. El pago
// (opcional) se carga al mismo tiempo que los productos y queda enlazado
// al pedido dentro de la misma transacción, sin un paso aparte.
app.post("/api/orders/register", async (req, res) => {
  const { customerId, sellerId, items, payments, chargeType } = req.body;
  if (!Number.isInteger(customerId)) {
    return res.status(400).json({ error: "Cliente inválido" });
  }
  if (!Number.isInteger(sellerId)) {
    return res.status(400).json({ error: "Selecciona el vendedor" });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "El pedido no tiene ítems" });
  }
  if (chargeType !== undefined && !["Normal", "Contraentrega"].includes(chargeType)) {
    return res.status(400).json({ error: "Tipo de cobro inválido" });
  }
  const resolvedChargeType = chargeType === "Contraentrega" ? "Contraentrega" : "Normal";
  if (payments !== undefined) {
    if (!Array.isArray(payments)) {
      return res.status(400).json({ error: "Los pagos son inválidos" });
    }
    for (const p of payments) {
      validatePaymentInput(p);
    }
  }
  const settings = await getSettings();
  const maxDiscount = isAuthenticated(req) ? settings.maxItemDiscountAdmin : settings.maxItemDiscountPublic;
  for (const item of items) {
    const isProduct = Number.isInteger(item?.productId);
    const isService = Number.isInteger(item?.serviceId);
    if (isProduct === isService) {
      return res.status(400).json({ error: "Hay un ítem inválido en el pedido" });
    }
    if (!Number.isInteger(item?.quantity) || item.quantity <= 0) {
      return res.status(400).json({ error: "Hay un ítem inválido en el pedido" });
    }
    if (isProduct && !item?.colorName) {
      return res.status(400).json({ error: "Hay un producto inválido en el pedido" });
    }
    const discount = item.discount ?? 0;
    if (typeof discount !== "number" || !Number.isFinite(discount) || discount < 0 || discount > maxDiscount) {
      return res.status(400).json({ error: `El descuento por ítem no puede superar S/.${maxDiscount}` });
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: customerRows } = await client.query(
      "SELECT id, delivery_type, first_name, mobile FROM customers WHERE id = $1",
      [customerId]
    );
    if (customerRows.length === 0) {
      throw new Error("El cliente no existe");
    }
    const customer = customerRows[0];

    const { rows: sellerRows } = await client.query("SELECT id, username FROM users WHERE id = $1 AND role = 'Vendedor'", [sellerId]);
    if (sellerRows.length === 0) {
      throw new Error("El vendedor no existe o ya no tiene ese perfil");
    }
    const seller = sellerRows[0];

    const lineItems = [];
    let total = 0;

    for (const item of items) {
      if (Number.isInteger(item.serviceId)) {
        const { rows: serviceRows } = await client.query(
          "SELECT id, name, code, price FROM services WHERE id = $1",
          [item.serviceId]
        );
        if (serviceRows.length === 0) {
          throw new Error(`El servicio #${item.serviceId} ya no existe`);
        }
        const service = serviceRows[0];
        const unitPrice = Number(service.price);
        const discount = Math.min(item.discount ?? 0, unitPrice * item.quantity);
        const subtotal = unitPrice * item.quantity - discount;
        total += subtotal;
        lineItems.push({
          productId: null,
          serviceId: service.id,
          productName: service.name,
          productCode: service.code ?? "",
          colorName: "",
          unitPrice,
          quantity: item.quantity,
          discount,
          subtotal,
        });
        continue;
      }

      const { rows: productRows } = await client.query(
        "SELECT id, name, code, price, colors FROM products WHERE id = $1 FOR UPDATE",
        [item.productId]
      );
      if (productRows.length === 0) {
        throw new Error(`El producto #${item.productId} ya no existe`);
      }
      const product = productRows[0];
      const colors = product.colors ?? [];
      const colorIndex = colors.findIndex((c) => c.name.trim() === item.colorName.trim());
      if (colorIndex === -1) {
        throw new Error(`"${product.name}" ya no tiene el color "${item.colorName}"`);
      }
      const color = colors[colorIndex];
      if (color.stock < item.quantity) {
        throw new Error(`No hay suficiente stock de "${product.name}" (${item.colorName}): quedan ${color.stock}`);
      }
      colors[colorIndex] = { ...color, stock: color.stock - item.quantity };
      await client.query("UPDATE products SET colors = $1 WHERE id = $2", [JSON.stringify(colors), product.id]);

      const unitPrice = Number(product.price);
      const discount = Math.min(item.discount ?? 0, unitPrice * item.quantity);
      const subtotal = unitPrice * item.quantity - discount;
      total += subtotal;
      lineItems.push({
        productId: product.id,
        serviceId: null,
        productName: product.name,
        productCode: product.code ?? "",
        colorName: item.colorName,
        unitPrice,
        quantity: item.quantity,
        discount,
        subtotal,
      });
    }

    const { rows: orderRows } = await client.query(
      "INSERT INTO orders (customer_id, seller_id, total, type, charge_type) VALUES ($1, $2, $3, 'Pedido', $4) RETURNING *",
      [customerId, sellerId, total, resolvedChargeType]
    );
    const order = orderRows[0];

    const insertedItems = [];
    for (const li of lineItems) {
      const { rows } = await client.query(
        `INSERT INTO order_items (order_id, product_id, service_id, product_name, product_code, color_name, unit_price, quantity, discount, subtotal)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [order.id, li.productId, li.serviceId, li.productName, li.productCode, li.colorName, li.unitPrice, li.quantity, li.discount, li.subtotal]
      );
      insertedItems.push(rows[0]);
    }

    if (Array.isArray(payments) && payments.length > 0) {
      let deadline = null;
      let status = order.status;
      for (const p of payments) {
        const result = await applyPayment(client, order.id, total, deadline, status, { ...p, registeredBy: seller.username }, settings.separationDays, resolvedChargeType);
        deadline = result.separationDeadline;
        status = result.status;
      }
    }
    // Contraentrega en un delivery elegible salta directo a "Pendiente de
    // envío" aunque el pago (si hubo) no cubra el total — mismo bypass que
    // el PUT de tipo de cobro, aplicado también al registrar el pedido.
    if (resolvedChargeType === "Contraentrega" && CHARGE_TYPE_DELIVERY_TYPES.includes(customer.delivery_type)) {
      await client.query(
        "UPDATE orders SET status = 'Pendiente de envío' WHERE id = $1 AND status IN ('Registrado', 'Separación', 'Separado en almacén')",
        [order.id]
      );
    }
    const { rows: finalOrderRows } = await client.query("SELECT * FROM orders WHERE id = $1", [order.id]);
    const { rows: paymentRows } = await client.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [order.id]);

    await client.query("COMMIT");
    const mappedOrder = mapOrder(finalOrderRows[0], insertedItems, paymentRows);
    res.status(201).json(mappedOrder);
    // No se espera la respuesta de WhatsApp para no atrasar la del pedido —
    // sendOrderRegistrationWhatsApp nunca lanza, así que esto es seguro.
    sendOrderRegistrationWhatsApp(mappedOrder, { firstName: customer.first_name, mobile: customer.mobile });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Manda por WhatsApp el estado actual del pedido al cliente — reemplaza el
// botón que antes abría un link wa.me para que alguien le diera "Enviar" a
// mano (ver AdminOrders.tsx). Solo panel admin: quien decide cuándo avisar
// sigue siendo el vendedor, pero ya no hace falta el segundo clic en WhatsApp.
app.put("/api/orders/:id/send-status-whatsapp", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  const { rows: orderRows } = await pool.query("SELECT * FROM orders WHERE id = $1", [id]);
  if (orderRows.length === 0) {
    return res.status(404).json({ error: "Pedido no encontrado" });
  }
  const { rows: customerRows } = await pool.query("SELECT first_name, mobile FROM customers WHERE id = $1", [orderRows[0].customer_id]);
  if (customerRows.length === 0) {
    return res.status(404).json({ error: "Cliente no encontrado" });
  }
  const { rows: itemRows } = await pool.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [id]);
  const { rows: paymentRows } = await pool.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [id]);
  const order = mapOrder(orderRows[0], itemRows, paymentRows);
  const customer = { firstName: customerRows[0].first_name, mobile: customerRows[0].mobile };

  const settings = await getSettings();
  if (settings.whatsappSemiAutomatic) {
    const { phone, message } = await buildOrderStatusMessage(order, customer);
    return res.json({ sent: false, phone, message });
  }

  const sent = await sendOrderStatusWhatsApp(order, customer);
  if (!sent) return res.status(502).json({ error: "No se pudo enviar el mensaje de WhatsApp" });
  res.json({ sent: true });
});

// Regularización de Separaciones: registra pedidos históricos (fuera del
// flujo normal), sin tocar el stock de los productos — el movimiento físico
// ya ocurrió antes, esto solo lo deja asentado en el sistema. A diferencia
// de /orders/register, el precio de cada ítem se ingresa a mano y el
// producto no tiene que existir en el catálogo (product_id queda null en
// ese caso, con nombre/código/color escritos directamente).
app.post("/api/orders/regularize", async (req, res) => {
  const { customerId, sellerId, items, payment } = req.body;
  if (!Number.isInteger(customerId)) {
    return res.status(400).json({ error: "Cliente inválido" });
  }
  if (!Number.isInteger(sellerId)) {
    return res.status(400).json({ error: "Selecciona el vendedor" });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "El pedido no tiene productos" });
  }
  for (const item of items) {
    if (item?.productId !== null && !Number.isInteger(item?.productId)) {
      return res.status(400).json({ error: "Hay un producto inválido en el pedido" });
    }
    if (!item?.productName?.trim()) {
      return res.status(400).json({ error: "Falta el nombre de un ítem" });
    }
    if (typeof item?.unitPrice !== "number" || !Number.isFinite(item.unitPrice) || item.unitPrice < 0) {
      return res.status(400).json({ error: `El precio de "${item.productName}" es inválido` });
    }
    if (!Number.isInteger(item?.quantity) || item.quantity <= 0) {
      return res.status(400).json({ error: `La cantidad de "${item.productName}" es inválida` });
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: customerRows } = await client.query("SELECT id FROM customers WHERE id = $1", [customerId]);
    if (customerRows.length === 0) {
      throw new Error("El cliente no existe");
    }

    const { rows: sellerRows } = await client.query("SELECT id, username FROM users WHERE id = $1 AND role = 'Vendedor'", [sellerId]);
    if (sellerRows.length === 0) {
      throw new Error("El vendedor no existe o ya no tiene ese perfil");
    }
    const seller = sellerRows[0];

    const total = items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);

    const { rows: orderRows } = await client.query(
      "INSERT INTO orders (customer_id, seller_id, total, type) VALUES ($1, $2, $3, 'Regularización') RETURNING *",
      [customerId, sellerId, total]
    );
    const order = orderRows[0];

    const insertedItems = [];
    for (const item of items) {
      const subtotal = item.unitPrice * item.quantity;
      const { rows } = await client.query(
        `INSERT INTO order_items (order_id, product_id, product_name, product_code, color_name, unit_price, quantity, subtotal)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [order.id, item.productId ?? null, item.productName.trim(), (item.productCode ?? "").trim(), (item.colorName ?? "").trim(), item.unitPrice, item.quantity, subtotal]
      );
      insertedItems.push(rows[0]);
    }

    if (payment !== undefined) {
      validatePaymentInput(payment);
      const settings = await getSettings();
      await applyPayment(client, order.id, total, null, order.status, { ...payment, registeredBy: seller.username }, settings.separationDays, order.charge_type);
    }
    const { rows: finalOrderRows } = await client.query("SELECT * FROM orders WHERE id = $1", [order.id]);
    const { rows: paymentRows } = await client.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [order.id]);

    await client.query("COMMIT");
    res.status(201).json(mapOrder(finalOrderRows[0], insertedItems, paymentRows));
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Registro de pago desde el panel admin: queda atribuido al usuario logueado.
app.post("/api/orders/:id/payments", requireAuth, async (req, res) => {
  const orderId = Number(req.params.id);
  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  try {
    validatePaymentInput(req.body);
    const result = await registerPaymentTx(orderId, { ...req.body, registeredBy: req.user.sub });
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Transición de estado a mano desde el panel: cuando el pedido ya está
// armado/empacado en el almacén, esperando que lo recojan, pasa de
// "Pendiente de envío" a "Listo para delivery" — un paso intermedio antes
// de "Entregado a delivery", sin ningún requisito extra (el recibo del
// envío se sigue pidiendo recién en ese último paso).
app.put("/api/orders/:id/ready-for-delivery", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  const { rows } = await pool.query(
    "UPDATE orders SET status = 'Listo para delivery' WHERE id = $1 AND status = 'Pendiente de envío' RETURNING *",
    [id]
  );
  if (rows.length === 0) {
    const { rows: existing } = await pool.query("SELECT id FROM orders WHERE id = $1", [id]);
    if (existing.length === 0) return res.status(404).json({ error: "Pedido no encontrado" });
    return res.status(400).json({ error: "Solo se puede marcar como listo para delivery un pedido en Pendiente de envío" });
  }
  const { rows: itemRows } = await pool.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [id]);
  const { rows: paymentRows } = await pool.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [id]);
  res.json(mapOrder(rows[0], itemRows, paymentRows));
});

// Transición de estado a mano desde el panel: cuando el paquete ya se le
// entregó al courier/delivery, deja de estar "Listo para delivery" y pasa a
// "Entregado a delivery". El resto del ciclo de vida (Registrado →
// Separación/Pendiente de envío) sigue calculándose solo a partir de los
// pagos, nunca a mano. Para Shalom/Olva/Marvisur, además exige que ya se
// haya subido el recibo del envío (ver PUT /api/orders/:id/receipt) —
// salvo que settings.requireDeliveryReceipt esté apagado (Admin >
// Configuración), en cuyo caso ese requisito no aplica para nadie.
app.put("/api/orders/:id/deliver", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: orderRows } = await client.query(
      `SELECT o.id, o.status, o.receipt_image, c.delivery_type
       FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1 FOR UPDATE OF o`,
      [id]
    );
    if (orderRows.length === 0) {
      throw Object.assign(new Error("Pedido no encontrado"), { status: 404 });
    }
    const order = orderRows[0];
    if (order.status !== "Listo para delivery") {
      throw new Error("Solo se puede marcar como entregado a delivery un pedido Listo para delivery");
    }
    const settings = await getSettings();
    if (settings.requireDeliveryReceipt && COURIER_DELIVERY_TYPES.includes(order.delivery_type) && !order.receipt_image) {
      throw new Error("Sube el recibo del envío antes de marcar el pedido como entregado a delivery");
    }
    const { rows } = await client.query(
      "UPDATE orders SET status = 'Entregado a delivery' WHERE id = $1 RETURNING *",
      [id]
    );
    const { rows: itemRows } = await client.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [id]);
    const { rows: paymentRows } = await client.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [id]);
    await client.query("COMMIT");
    res.json(mapOrder(rows[0], itemRows, paymentRows));
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(err.status ?? 400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Guarda el recibo del envío (foto/captura) y una clave de rastreo opcional
// — pensado para Shalom/Olva/Marvisur, aunque el endpoint no lo exige (la
// restricción real está en /deliver, arriba).
app.put("/api/orders/:id/receipt", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { receiptImage, trackingCode } = req.body;
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  if (!receiptImage?.trim()) {
    return res.status(400).json({ error: "Sube el recibo del envío" });
  }
  const { rows } = await pool.query(
    "UPDATE orders SET receipt_image = $1, tracking_code = $2 WHERE id = $3 RETURNING *",
    [receiptImage.trim(), (trackingCode ?? "").trim(), id]
  );
  if (rows.length === 0) return res.status(404).json({ error: "Pedido no encontrado" });
  const { rows: itemRows } = await pool.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [id]);
  const { rows: paymentRows } = await pool.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [id]);
  res.json(mapOrder(rows[0], itemRows, paymentRows));
});

// Ubicación física donde quedó guardado el producto mientras el pedido
// sigue en "Separación" — se guarda por separado del cambio de estado en
// sí (mismo criterio que el recibo del envío arriba): el admin la elige y
// la guarda primero, y recién con eso puesto se habilita el botón de abajo
// para pasar a "Separado en almacén" (para control de stock/inventario:
// nunca queda un pedido separado en almacén sin saber dónde está).
app.put("/api/orders/:id/warehouse-location", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const location = (req.body.location ?? "").toString().trim();
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  if (!location) {
    return res.status(400).json({ error: "Selecciona una ubicación" });
  }
  const { rows: validLocation } = await pool.query("SELECT 1 FROM warehouse_locations WHERE name = $1", [location]);
  if (validLocation.length === 0) {
    return res.status(400).json({ error: "Ubicación inválida" });
  }
  const { rows } = await pool.query("UPDATE orders SET warehouse_location = $1 WHERE id = $2 RETURNING *", [location, id]);
  if (rows.length === 0) return res.status(404).json({ error: "Pedido no encontrado" });
  const { rows: itemRows } = await pool.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [id]);
  const { rows: paymentRows } = await pool.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [id]);
  res.json(mapOrder(rows[0], itemRows, paymentRows));
});

// Otra transición a mano: mientras un pedido está en "Separación" (pago
// parcial), deja marcar que el producto ya se apartó físicamente en el
// almacén, sin que eso cambie nada del cálculo de pagos/plazo.
app.put("/api/orders/:id/warehouse", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  const { rows } = await pool.query(
    "UPDATE orders SET status = 'Separado en almacén' WHERE id = $1 AND status = 'Separación' RETURNING *",
    [id]
  );
  if (rows.length === 0) {
    const { rows: existing } = await pool.query("SELECT id FROM orders WHERE id = $1", [id]);
    if (existing.length === 0) return res.status(404).json({ error: "Pedido no encontrado" });
    return res.status(400).json({ error: "Solo se puede marcar como separado en almacén un pedido en Separación" });
  }
  const { rows: itemRows } = await pool.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [id]);
  const { rows: paymentRows } = await pool.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [id]);
  res.json(mapOrder(rows[0], itemRows, paymentRows));
});

// Un pedido ya pagado del todo ("Pendiente de envío") puede guardarse en
// almacén para acumularlo con otros pedidos del mismo cliente y despachar
// todo junto más adelante — distinto de "Separado en almacén", que es para
// pedidos con pago parcial. Solo se llega a este estado desde "Pendiente de
// envío"; para salir hace falta liberarlo a mano (ver endpoint de abajo),
// porque al estar ya pagado del todo no hay un pago futuro que lo empuje de
// vuelta solo.
app.put("/api/orders/:id/accumulate", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  const { rows } = await pool.query(
    "UPDATE orders SET status = 'Pendiente de envío en almacén por acumulación' WHERE id = $1 AND status = 'Pendiente de envío' RETURNING *",
    [id]
  );
  if (rows.length === 0) {
    const { rows: existing } = await pool.query("SELECT id FROM orders WHERE id = $1", [id]);
    if (existing.length === 0) return res.status(404).json({ error: "Pedido no encontrado" });
    return res.status(400).json({ error: "Solo se puede guardar en almacén por acumulación un pedido en Pendiente de envío" });
  }
  const { rows: itemRows } = await pool.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [id]);
  const { rows: paymentRows } = await pool.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [id]);
  res.json(mapOrder(rows[0], itemRows, paymentRows));
});

app.put("/api/orders/:id/release-accumulate", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  const { rows } = await pool.query(
    "UPDATE orders SET status = 'Pendiente de envío' WHERE id = $1 AND status = 'Pendiente de envío en almacén por acumulación' RETURNING *",
    [id]
  );
  if (rows.length === 0) {
    const { rows: existing } = await pool.query("SELECT id FROM orders WHERE id = $1", [id]);
    if (existing.length === 0) return res.status(404).json({ error: "Pedido no encontrado" });
    return res.status(400).json({ error: "Este pedido no está guardado en almacén por acumulación" });
  }
  const { rows: itemRows } = await pool.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [id]);
  const { rows: paymentRows } = await pool.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [id]);
  res.json(mapOrder(rows[0], itemRows, paymentRows));
});

const ACCUMULATING_STATUS = "Pendiente de envío en almacén por acumulación";

// Recalcula estado/plazo de un pedido después de que cambió su total (por
// agregar, editar o quitar un ítem) — misma regla que applyPayment: solo
// toca el estado si el pedido ya estaba en Separación/Pendiente de envío/
// acumulación (es decir, si ya había al menos un pago); antes de eso no hay
// nada que recalcular. Si ya eligieron Contraentrega, el saldo pendiente no
// lo devuelve a Separación — quien reparte sigue cobrando el resto al
// entregar.
// Un pedido "en almacén por acumulación" solo es válido mientras siga
// pagado del todo (ver PUT /api/orders/:id/accumulate) — si se le agrega
// un ítem y deja de estarlo, tiene que salir de ahí y volver a Separación,
// si no se queda con una etiqueta de envío en vez de la de separación que
// le corresponde.
// extendDeadline: solo lo pasa en true POST /api/orders/:id/items (agregar
// un producto/servicio nuevo) — ahí el plazo se corre a
// "hoy + separationDays" aunque ya hubiera uno puesto, porque agregar algo
// al pedido es, en la práctica, un nuevo compromiso de compra. Editar un
// descuento, la cantidad de un servicio, o quitar un ítem NO mueven el
// plazo — siguen dejando el que ya había (o poniendo uno recién si todavía
// no tenía, ej. un pedido que recién pasa a deber por primera vez).
const RECOMPUTABLE_STATUSES = ["Separación", "Separado en almacén", "Pendiente de envío", ACCUMULATING_STATUS];
const recomputeOrderStatusForTotal = async (client, orderId, newTotal, order, separationDays, { extendDeadline = false } = {}) => {
  if (!RECOMPUTABLE_STATUSES.includes(order.status)) {
    return { status: order.status, separationDeadline: order.separation_deadline };
  }
  const { rows: paidRows } = await client.query("SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE order_id = $1", [orderId]);
  const paid = Number(paidRows[0].paid);
  const isContraentrega = order.charge_type === "Contraentrega";
  const stillFullyPaid = paid >= newTotal || isContraentrega;
  let status;
  if (stillFullyPaid) {
    status = order.status === ACCUMULATING_STATUS ? ACCUMULATING_STATUS : "Pendiente de envío";
  } else if (order.status === "Separado en almacén") {
    // Ya tiene ubicación de almacén asignada: si un cambio de descuento
    // deja saldo pendiente de nuevo, no se regresa a "Separación" (perdería
    // la ubicación física); se queda en "Separado en almacén" hasta que se
    // pague o se libere manualmente.
    status = "Separado en almacén";
  } else {
    status = "Separación";
  }
  const freshDeadline = new Date(limaCalendarDayStart(new Date()).getTime() + separationDays * 24 * 60 * 60 * 1000);
  const separationDeadline =
    status === "Separación" ? (extendDeadline ? freshDeadline : order.separation_deadline ?? freshDeadline) : order.separation_deadline;
  return { status, separationDeadline };
};

// Agrega un producto o servicio a un pedido que ya existe, desde el panel
// admin. Productos se pueden agregar sin importar el tipo de delivery;
// servicios siguen solo para "Motorizado Delivery" (el motorizado puede
// volver a pasar por más mercadería antes de entregar). Recalcula el total
// y, si el pedido ya tenía algún pago (Separación o Pendiente de envío),
// también el estado — igual que applyPayment, pero disparado por un cambio
// de total en vez de un pago nuevo.
app.post("/api/orders/:id/items", requireAuth, async (req, res) => {
  const orderId = Number(req.params.id);
  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  const { productId, serviceId, colorName, quantity, discount } = req.body;
  const isProduct = Number.isInteger(productId);
  const isService = Number.isInteger(serviceId);
  if (isProduct === isService) {
    return res.status(400).json({ error: "Hay un ítem inválido" });
  }
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return res.status(400).json({ error: "Hay un ítem inválido" });
  }
  if (isProduct && !colorName) {
    return res.status(400).json({ error: "Selecciona un color" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: orderRows } = await client.query(
      `SELECT o.id, o.total, o.status, o.charge_type, o.separation_deadline, c.delivery_type
       FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1 FOR UPDATE OF o`,
      [orderId]
    );
    if (orderRows.length === 0) {
      throw new Error("El pedido no existe");
    }
    const order = orderRows[0];
    if (isService && order.delivery_type !== "Motorizado Delivery") {
      throw new Error('Solo se pueden agregar servicios a pedidos con delivery "Motorizado Delivery"');
    }

    const settings = await getSettings();
    const maxDiscount = settings.maxItemDiscountAdmin;
    const requestedDiscount = discount ?? 0;
    if (typeof requestedDiscount !== "number" || !Number.isFinite(requestedDiscount) || requestedDiscount < 0 || requestedDiscount > maxDiscount) {
      return res.status(400).json({ error: `El descuento por ítem no puede superar S/.${maxDiscount}` });
    }

    let li;
    if (isService) {
      const { rows: serviceRows } = await client.query("SELECT id, name, code, price FROM services WHERE id = $1", [serviceId]);
      if (serviceRows.length === 0) {
        throw new Error(`El servicio #${serviceId} ya no existe`);
      }
      const service = serviceRows[0];
      const unitPrice = Number(service.price);
      const itemDiscount = Math.min(requestedDiscount, unitPrice * quantity);
      const subtotal = unitPrice * quantity - itemDiscount;
      li = { productId: null, serviceId: service.id, productName: service.name, productCode: service.code ?? "", colorName: "", unitPrice, quantity, discount: itemDiscount, subtotal };
    } else {
      const { rows: productRows } = await client.query("SELECT id, name, code, price, colors FROM products WHERE id = $1 FOR UPDATE", [productId]);
      if (productRows.length === 0) {
        throw new Error(`El producto #${productId} ya no existe`);
      }
      const product = productRows[0];
      const colors = product.colors ?? [];
      const colorIndex = colors.findIndex((c) => c.name.trim() === colorName.trim());
      if (colorIndex === -1) {
        throw new Error(`"${product.name}" ya no tiene el color "${colorName}"`);
      }
      const color = colors[colorIndex];
      if (color.stock < quantity) {
        throw new Error(`No hay suficiente stock de "${product.name}" (${colorName}): quedan ${color.stock}`);
      }
      colors[colorIndex] = { ...color, stock: color.stock - quantity };
      await client.query("UPDATE products SET colors = $1 WHERE id = $2", [JSON.stringify(colors), product.id]);
      const unitPrice = Number(product.price);
      const itemDiscount = Math.min(requestedDiscount, unitPrice * quantity);
      const subtotal = unitPrice * quantity - itemDiscount;
      li = { productId: product.id, serviceId: null, productName: product.name, productCode: product.code ?? "", colorName, unitPrice, quantity, discount: itemDiscount, subtotal };
    }

    const newTotal = Number(order.total) + li.subtotal;
    await client.query(
      `INSERT INTO order_items (order_id, product_id, service_id, product_name, product_code, color_name, unit_price, quantity, discount, subtotal)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [orderId, li.productId, li.serviceId, li.productName, li.productCode, li.colorName, li.unitPrice, li.quantity, li.discount, li.subtotal]
    );

    const { status: newStatus, separationDeadline: newDeadline } = await recomputeOrderStatusForTotal(
      client,
      orderId,
      newTotal,
      order,
      settings.separationDays,
      { extendDeadline: true }
    );
    await client.query("UPDATE orders SET total = $1, status = $2, separation_deadline = $3 WHERE id = $4", [newTotal, newStatus, newDeadline, orderId]);

    const { rows: finalOrderRows } = await client.query("SELECT * FROM orders WHERE id = $1", [orderId]);
    const { rows: itemRows } = await client.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [orderId]);
    const { rows: paymentRows } = await client.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [orderId]);
    await client.query("COMMIT");
    res.status(201).json(mapOrder(finalOrderRows[0], itemRows, paymentRows));
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Edita la cantidad (y el descuento) de un servicio ya agregado a un
// pedido — no aplica a productos, ahí lo editable es el color (ver el
// endpoint de arriba). Recalcula el total y, si corresponde, el estado.
app.put("/api/orders/:orderId/items/:itemId/service", requireAuth, async (req, res) => {
  const orderId = Number(req.params.orderId);
  const itemId = Number(req.params.itemId);
  const { quantity, discount } = req.body;
  if (!Number.isInteger(orderId) || !Number.isInteger(itemId)) {
    return res.status(400).json({ error: "Pedido o ítem inválido" });
  }
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return res.status(400).json({ error: "Cantidad inválida" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: orderRows } = await client.query(
      "SELECT id, total, status, charge_type, separation_deadline FROM orders WHERE id = $1 FOR UPDATE",
      [orderId]
    );
    if (orderRows.length === 0) {
      throw new Error("El pedido no existe");
    }
    const order = orderRows[0];

    const { rows: itemRows } = await client.query(
      "SELECT id, service_id, unit_price, subtotal FROM order_items WHERE id = $1 AND order_id = $2",
      [itemId, orderId]
    );
    if (itemRows.length === 0) {
      throw new Error("El ítem no existe en este pedido");
    }
    const item = itemRows[0];
    if (item.service_id === null) {
      throw new Error("Solo se puede editar la cantidad de un servicio");
    }

    const settings = await getSettings();
    const maxDiscount = settings.maxItemDiscountAdmin;
    const requestedDiscount = discount ?? 0;
    if (typeof requestedDiscount !== "number" || !Number.isFinite(requestedDiscount) || requestedDiscount < 0 || requestedDiscount > maxDiscount) {
      throw new Error(`El descuento por ítem no puede superar S/.${maxDiscount}`);
    }

    const unitPrice = Number(item.unit_price);
    const newDiscount = Math.min(requestedDiscount, unitPrice * quantity);
    const newSubtotal = unitPrice * quantity - newDiscount;
    const newTotal = Number(order.total) - Number(item.subtotal) + newSubtotal;

    await client.query("UPDATE order_items SET quantity = $1, discount = $2, subtotal = $3 WHERE id = $4", [quantity, newDiscount, newSubtotal, itemId]);

    const { status: newStatus, separationDeadline: newDeadline } = await recomputeOrderStatusForTotal(client, orderId, newTotal, order, settings.separationDays);
    await client.query("UPDATE orders SET total = $1, status = $2, separation_deadline = $3 WHERE id = $4", [newTotal, newStatus, newDeadline, orderId]);

    const { rows: finalOrderRows } = await client.query("SELECT * FROM orders WHERE id = $1", [orderId]);
    const { rows: finalItemRows } = await client.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [orderId]);
    const { rows: paymentRows } = await client.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [orderId]);
    await client.query("COMMIT");
    res.json(mapOrder(finalOrderRows[0], finalItemRows, paymentRows));
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Quita un producto o servicio de un pedido. Si es un producto de un
// pedido normal ("Pedido", no Regularización, que nunca descontó stock),
// le devuelve el stock al color correspondiente — si el producto o el
// color ya no existen, simplemente no hay a quién devolvérselo y se sigue
// de largo (mismo criterio que al eliminar el pedido entero). No deja
// vaciar el pedido del todo — para eso hay que eliminarlo entero.
app.delete("/api/orders/:orderId/items/:itemId", requireAuth, async (req, res) => {
  const orderId = Number(req.params.orderId);
  const itemId = Number(req.params.itemId);
  if (!Number.isInteger(orderId) || !Number.isInteger(itemId)) {
    return res.status(400).json({ error: "Pedido o ítem inválido" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: orderRows } = await client.query(
      "SELECT id, type, total, status, charge_type, separation_deadline FROM orders WHERE id = $1 FOR UPDATE",
      [orderId]
    );
    if (orderRows.length === 0) {
      throw new Error("El pedido no existe");
    }
    const order = orderRows[0];

    const { rows: itemRows } = await client.query(
      "SELECT id, product_id, service_id, color_name, quantity, subtotal FROM order_items WHERE id = $1 AND order_id = $2",
      [itemId, orderId]
    );
    if (itemRows.length === 0) {
      throw new Error("El ítem no existe en este pedido");
    }
    const item = itemRows[0];

    const { rows: countRows } = await client.query("SELECT COUNT(*)::int AS count FROM order_items WHERE order_id = $1", [orderId]);
    if (countRows[0].count <= 1) {
      throw new Error("El pedido no puede quedar sin ítems");
    }

    if (order.type === "Pedido" && item.product_id !== null) {
      const { rows: productRows } = await client.query("SELECT colors FROM products WHERE id = $1 FOR UPDATE", [item.product_id]);
      if (productRows.length > 0) {
        const colors = productRows[0].colors ?? [];
        const colorIndex = colors.findIndex((c) => c.name.trim() === item.color_name.trim());
        if (colorIndex !== -1) {
          colors[colorIndex] = { ...colors[colorIndex], stock: colors[colorIndex].stock + item.quantity };
          await client.query("UPDATE products SET colors = $1 WHERE id = $2", [JSON.stringify(colors), item.product_id]);
        }
      }
    }

    await client.query("DELETE FROM order_items WHERE id = $1", [itemId]);

    const newTotal = Number(order.total) - Number(item.subtotal);
    const settings = await getSettings();
    const { status: newStatus, separationDeadline: newDeadline } = await recomputeOrderStatusForTotal(client, orderId, newTotal, order, settings.separationDays);
    await client.query("UPDATE orders SET total = $1, status = $2, separation_deadline = $3 WHERE id = $4", [newTotal, newStatus, newDeadline, orderId]);

    const { rows: finalOrderRows } = await client.query("SELECT * FROM orders WHERE id = $1", [orderId]);
    const { rows: finalItemRows } = await client.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [orderId]);
    const { rows: paymentRows } = await client.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [orderId]);
    await client.query("COMMIT");
    res.json(mapOrder(finalOrderRows[0], finalItemRows, paymentRows));
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Tipo de cobro del pedido (Normal/Contraentrega). Elegir "Contraentrega" en
// un pedido Motorizado Delivery/Shalom/Olva/Marvisur que todavía tiene
// saldo pendiente lo pasa a "Pendiente de envío" sin exigir que esté pagado
// del todo — quien reparte cobra el resto al entregar, y desde ahí ya se
// puede imprimir la etiqueta (con la línea "Cobrar" al final).
app.put("/api/orders/:id/charge-type", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { chargeType } = req.body;
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  if (!["Normal", "Contraentrega"].includes(chargeType)) {
    return res.status(400).json({ error: "Tipo de cobro inválido" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: orderRows } = await client.query(
      `SELECT o.id, o.status, c.delivery_type
       FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1 FOR UPDATE OF o`,
      [id]
    );
    if (orderRows.length === 0) {
      throw new Error("Pedido no encontrado");
    }
    const order = orderRows[0];
    // Cualquier estado previo al envío (recién registrado, en separación o
    // ya separado en almacén, todavía sin pagar del todo) salta directo a
    // "Pendiente de envío" al elegir Contraentrega — no hace falta que haya
    // pasado primero por "Separación".
    const preShippingStatuses = ["Registrado", "Separación", "Separado en almacén"];
    const newStatus =
      chargeType === "Contraentrega" && CHARGE_TYPE_DELIVERY_TYPES.includes(order.delivery_type) && preShippingStatuses.includes(order.status)
        ? "Pendiente de envío"
        : order.status;
    const { rows } = await client.query(
      "UPDATE orders SET charge_type = $1, status = $2 WHERE id = $3 RETURNING *",
      [chargeType, newStatus, id]
    );
    const { rows: itemRows } = await client.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [id]);
    const { rows: paymentRows } = await client.query("SELECT * FROM payments WHERE order_id = $1 ORDER BY id", [id]);
    await client.query("COMMIT");
    res.json(mapOrder(rows[0], itemRows, paymentRows));
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// "YYYY-MM-DD"/"HH:MM:SS" en hora de Lima, para cbc:IssueDate/IssueTime del
// XML de SUNAT (ver server/sunat.js) — mismo offset fijo (Perú no tiene
// horario de verano) que LIMA_OFFSET_MS/limaCalendarDayStart de más arriba.
const limaDateTimeStrings = (date) => {
  const shifted = new Date(date.getTime() - LIMA_OFFSET_MS);
  const pad2local = (n) => String(n).padStart(2, "0");
  const issueDateLima = `${shifted.getUTCFullYear()}-${pad2local(shifted.getUTCMonth() + 1)}-${pad2local(shifted.getUTCDate())}`;
  const issueTimeLima = `${pad2local(shifted.getUTCHours())}:${pad2local(shifted.getUTCMinutes())}:${pad2local(shifted.getUTCSeconds())}`;
  return { issueDateLima, issueTimeLima };
};

const mapBoleta = (row) => ({
  id: row.id,
  serie: row.serie,
  correlativo: row.correlativo,
  status: row.status,
  sunatResponseCode: row.sunat_response_code,
  sunatResponseDescription: row.sunat_response_description,
  errorMessage: row.error_message,
  driveFileId: row.drive_file_id || null,
  createdAt: row.created_at,
});

// Arma la representación impresa (PDF) de una boleta ya aceptada — usado
// tanto por GET /boleta/pdf (bajo demanda) como por el respaldo automático
// en Google Drive justo después de la aceptación de SUNAT. Recibe la fila
// de sunat_boletas (foto del momento de la emisión) y el breakdown de
// ítems ya calculado, para no repetir esa parte entre los dos call sites.
const generateBoletaPdfBuffer = async (boletaRow, breakdown, issueDateLima) => {
  const qrText = buildBoletaQrText({
    serie: boletaRow.serie,
    correlativo: boletaRow.correlativo,
    issueDateLima,
    customerDocTypeCode: boletaRow.customer_document_type,
    customerDocNumber: boletaRow.customer_document_number,
    breakdown,
  });
  const qrPng = await buildBoletaQrPng(qrText);
  return buildBoletaPdf({
    serie: boletaRow.serie,
    correlativo: boletaRow.correlativo,
    issueDateLima,
    customerName: boletaRow.customer_name,
    customerDocLabel: documentTypeLabel(boletaRow.customer_document_type),
    customerDocNumber: boletaRow.customer_document_number,
    breakdown,
    qrPng,
  });
};

// Emite (o reintenta) la boleta electrónica de un pedido ante SUNAT. Cubre
// tanto la primera emisión como el reintento tras una falla de red — ver
// el plan: tres desenlaces posibles (red/timeout, soap:Fault, CDR de
// SUNAT), cada uno con su propio manejo, porque acá hay dinero y
// obligaciones tributarias reales de por medio, no solo una UX a cuidar.
app.post("/api/orders/:id/boleta", requireAuth, async (req, res) => {
  const orderId = Number(req.params.id);
  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  if (!loadSunatCertificate()) {
    return res.status(500).json({ error: "SUNAT no está configurado" });
  }
  const serie = process.env.SUNAT_SERIE_BOLETA || "B001";

  const { rows: orderRows } = await pool.query(
    `SELECT o.id, o.total, o.status, o.customer_id, c.document_type, c.document_number,
            c.first_name, c.paternal_surname, c.maternal_surname
     FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1`,
    [orderId]
  );
  if (orderRows.length === 0) {
    return res.status(404).json({ error: "Pedido no encontrado" });
  }
  const orderRow = orderRows[0];
  if (Number(orderRow.total) <= 0) {
    return res.status(400).json({ error: "El pedido no tiene un total válido" });
  }
  const customer = {
    documentType: orderRow.document_type,
    documentNumber: orderRow.document_number,
    firstName: orderRow.first_name,
    paternalSurname: orderRow.paternal_surname,
    maternalSurname: orderRow.maternal_surname,
  };
  if (!customer.documentNumber?.trim()) {
    return res.status(400).json({ error: "El cliente no tiene un documento válido para emitir boleta" });
  }

  const { rows: itemRows } = await pool.query(
    "SELECT product_id, service_id, product_name, product_code, color_name, unit_price, quantity, subtotal FROM order_items WHERE order_id = $1 ORDER BY id",
    [orderId]
  );
  if (itemRows.length === 0) {
    return res.status(400).json({ error: "El pedido no tiene ítems" });
  }
  const items = itemRows.map((i) => ({
    productId: i.product_id,
    serviceId: i.service_id,
    productName: i.product_name,
    productCode: i.product_code,
    colorName: i.color_name,
    unitPrice: Number(i.unit_price),
    quantity: i.quantity,
    subtotal: Number(i.subtotal),
  }));
  const breakdown = computeIgvBreakdown(items);

  const { rows: existingRows } = await pool.query(
    "SELECT * FROM sunat_boletas WHERE order_id = $1 ORDER BY id DESC LIMIT 1",
    [orderId]
  );
  const existing = existingRows[0];
  if (existing && ["pendiente", "aceptado", "aceptado_con_observaciones"].includes(existing.status)) {
    return res.status(409).json({ error: "Este pedido ya tiene una boleta emitida" });
  }

  let boletaRow;
  let zipBuffer;
  let zipFilename;
  if (existing && existing.status === "error_envio") {
    // Reintento: reusa el XML ya firmado y el correlativo ya asignado, sin
    // rearmar ni gastar uno nuevo.
    boletaRow = existing;
    const built = await buildZip({
      ruc: process.env.SUNAT_RUC,
      serie: existing.serie,
      correlativo: existing.correlativo,
      signedXml: existing.xml_firmado.toString("utf-8"),
    });
    zipBuffer = built.buffer;
    zipFilename = built.filename;
  } else {
    // Emisión nueva. El correlativo va dentro del XML (cbc:ID), así que no
    // se puede firmar antes de conocerlo — en cambio, el lock FOR UPDATE se
    // mantiene solo mientras dura el incremento en sí (transacción corta),
    // y el trabajo de firma/armado pesado pasa DESPUÉS del COMMIT, sin
    // ninguna fila bloqueada mientras tanto.
    const client = await pool.connect();
    let correlativo;
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO sunat_series (serie) VALUES ($1) ON CONFLICT (serie) DO NOTHING", [serie]);
      const { rows: serieRows } = await client.query("SELECT last_correlativo FROM sunat_series WHERE serie = $1 FOR UPDATE", [serie]);
      correlativo = serieRows[0].last_correlativo + 1;
      await client.query("UPDATE sunat_series SET last_correlativo = $1 WHERE serie = $2", [correlativo, serie]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: err.message });
    } finally {
      client.release();
    }

    try {
      const { issueDateLima, issueTimeLima } = limaDateTimeStrings(new Date());
      const unsignedXml = buildBoletaXml({ serie, correlativo, issueDateLima, issueTimeLima, customer, breakdown });
      const signedXml = signXml(unsignedXml);
      const { rows: insertedRows } = await pool.query(
        `INSERT INTO sunat_boletas
           (order_id, serie, correlativo, customer_document_type, customer_document_number, customer_name, op_gravada, igv, total, xml_firmado, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pendiente') RETURNING *`,
        [
          orderId,
          serie,
          correlativo,
          documentTypeCode(customer.documentType),
          customer.documentNumber,
          [customer.firstName, customer.paternalSurname, customer.maternalSurname].filter(Boolean).join(" "),
          breakdown.opGravada,
          breakdown.igv,
          breakdown.total,
          Buffer.from(signedXml, "utf-8"),
        ]
      );
      boletaRow = insertedRows[0];
      const built = await buildZip({ ruc: process.env.SUNAT_RUC, serie, correlativo, signedXml });
      zipBuffer = built.buffer;
      zipFilename = built.filename;
    } catch (err) {
      // El correlativo ya quedó reservado en sunat_series (no se puede
      // "devolver" sin arriesgar una carrera con otra emisión concurrente)
      // — este pedido va a tener que reintentar con el siguiente
      // correlativo. No debería pasar nunca en la práctica (build/sign son
      // trabajo local, sin red de por medio), pero si pasa, no hay fila en
      // sunat_boletas que actualizar, así que se responde directo.
      console.error("Error armando/firmando la boleta:", err);
      return res.status(500).json({ error: "No se pudo armar la boleta: " + err.message });
    }
  }

  // La llamada a SUNAT queda deliberadamente fuera de la transacción de
  // arriba (que ya hizo COMMIT) — un fallo acá actualiza la fila ya
  // confirmada con un UPDATE aparte, sin arriesgar el correlativo.
  try {
    const soapText = await sendBillToSunat(zipBuffer, zipFilename);
    const parsed = await parseSendBillResponse(soapText);

    if (parsed.fault) {
      const { rows } = await pool.query(
        "UPDATE sunat_boletas SET status = 'rechazado', error_message = $1 WHERE id = $2 RETURNING *",
        [`${parsed.fault.code}: ${parsed.fault.message}`, boletaRow.id]
      );
      return res.status(422).json({ error: parsed.fault.message || "SUNAT rechazó la solicitud", boleta: mapBoleta(rows[0]) });
    }

    const status = classifyCdrStatus(parsed.responseCode);
    const { rows } = await pool.query(
      `UPDATE sunat_boletas
         SET status = $1, sunat_response_code = $2, sunat_response_description = $3, cdr_zip = $4, sent_at = now()
       WHERE id = $5 RETURNING *`,
      [status, parsed.responseCode, parsed.description, parsed.cdrZipBuffer, boletaRow.id]
    );
    if (status === "rechazado") {
      return res.status(422).json({ error: parsed.description || "SUNAT rechazó la boleta", boleta: mapBoleta(rows[0]) });
    }

    let acceptedRow = rows[0];
    // Respaldo en Google Drive — best effort: SUNAT ya aceptó el
    // comprobante real, eso es lo legalmente relevante. Un fallo acá nunca
    // debe leerse como que la boleta falló, solo queda logueado para
    // reintentar la subida manualmente si hace falta.
    if (isDriveConfigured()) {
      try {
        const { issueDateLima } = limaDateTimeStrings(new Date(acceptedRow.created_at));
        const pdfBuffer = await generateBoletaPdfBuffer(acceptedRow, breakdown, issueDateLima);
        const filename = `${acceptedRow.serie}-${acceptedRow.correlativo} - ${acceptedRow.customer_name}.pdf`;
        const driveFileId = await uploadPdfToDrive(filename, pdfBuffer);
        const { rows: driveRows } = await pool.query(
          "UPDATE sunat_boletas SET drive_file_id = $1 WHERE id = $2 RETURNING *",
          [driveFileId, acceptedRow.id]
        );
        acceptedRow = driveRows[0];
      } catch (driveErr) {
        console.error("No se pudo subir la boleta a Google Drive:", driveErr);
        const { rows: driveRows } = await pool.query(
          "UPDATE sunat_boletas SET drive_upload_error = $1 WHERE id = $2 RETURNING *",
          [driveErr.message, acceptedRow.id]
        );
        acceptedRow = driveRows[0];
      }
    }
    res.json(mapBoleta(acceptedRow));
  } catch (err) {
    console.error("Error de red/timeout enviando la boleta a SUNAT:", err);
    await pool.query("UPDATE sunat_boletas SET status = 'error_envio', error_message = $1 WHERE id = $2", [err.message, boletaRow.id]);
    res.status(502).json({ error: "No se pudo contactar a SUNAT. Puedes reintentar sin perder el número de comprobante." });
  }
});

app.get("/api/orders/:id/boleta/xml", requireAuth, async (req, res) => {
  const orderId = Number(req.params.id);
  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  const { rows } = await pool.query("SELECT xml_firmado, serie, correlativo FROM sunat_boletas WHERE order_id = $1 ORDER BY id DESC LIMIT 1", [orderId]);
  if (rows.length === 0 || !rows[0].xml_firmado) {
    return res.status(404).json({ error: "Este pedido no tiene una boleta emitida" });
  }
  res.set("Content-Type", "application/xml");
  res.set("Content-Disposition", `attachment; filename="${rows[0].serie}-${rows[0].correlativo}.xml"`);
  res.send(rows[0].xml_firmado);
});

app.get("/api/orders/:id/boleta/cdr", requireAuth, async (req, res) => {
  const orderId = Number(req.params.id);
  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  const { rows } = await pool.query("SELECT cdr_zip, serie, correlativo FROM sunat_boletas WHERE order_id = $1 ORDER BY id DESC LIMIT 1", [orderId]);
  if (rows.length === 0 || !rows[0].cdr_zip) {
    return res.status(404).json({ error: "Este pedido no tiene un CDR de SUNAT todavía" });
  }
  res.set("Content-Type", "application/zip");
  res.set("Content-Disposition", `attachment; filename="CDR-${rows[0].serie}-${rows[0].correlativo}.zip"`);
  res.send(rows[0].cdr_zip);
});

// Representación impresa (PDF) de la boleta, para imprimir o mandarle al
// cliente. Se arma al vuelo a partir de lo ya guardado — nunca se persiste,
// es barato de rearmar y así nunca queda desactualizado. Usa los datos del
// cliente congelados en sunat_boletas (foto del momento de la emisión, no
// los datos actuales del cliente) y los ítems del pedido (también
// congelados en order_items), para que coincida exactamente con lo que se
// mandó a SUNAT.
app.get("/api/orders/:id/boleta/pdf", requireAuth, async (req, res) => {
  const orderId = Number(req.params.id);
  if (!Number.isInteger(orderId)) {
    return res.status(400).json({ error: "Pedido inválido" });
  }
  const { rows: boletaRows } = await pool.query("SELECT * FROM sunat_boletas WHERE order_id = $1 ORDER BY id DESC LIMIT 1", [orderId]);
  const boleta = boletaRows[0];
  if (!boleta || !["aceptado", "aceptado_con_observaciones"].includes(boleta.status)) {
    return res.status(404).json({ error: "Este pedido no tiene una boleta aceptada por SUNAT" });
  }

  const { rows: itemRows } = await pool.query(
    "SELECT product_name, color_name, unit_price, quantity, subtotal FROM order_items WHERE order_id = $1 ORDER BY id",
    [orderId]
  );
  const items = itemRows.map((i) => ({
    productName: i.product_name,
    colorName: i.color_name,
    unitPrice: Number(i.unit_price),
    quantity: i.quantity,
    subtotal: Number(i.subtotal),
  }));
  const breakdown = computeIgvBreakdown(items);
  const { issueDateLima } = limaDateTimeStrings(new Date(boleta.created_at));
  const pdfBuffer = await generateBoletaPdfBuffer(boleta, breakdown, issueDateLima);

  res.set("Content-Type", "application/pdf");
  res.set("Content-Disposition", `inline; filename="${boleta.serie}-${boleta.correlativo}.pdf"`);
  res.send(pdfBuffer);
});

// Metadatos Open Graph/Twitter por ruta: así, cuando se comparte por
// WhatsApp el link de una de estas páginas, la vista previa muestra su
// propio título/ícono y la URL real (en vez de siempre el logo y la URL de
// inicio, que es lo que salía con las etiquetas fijas del index.html).
// El ícono y a qué ruta aplica cada uno quedan fijos acá; el título y la
// descripción son editables desde el panel (tabla route_meta).
const ROUTE_KEYS = [
  { key: "regularizacion-separaciones", prefix: "/regularizacion-separaciones", image: "/og-regularizacion.jpg" },
  { key: "registro-pedido", prefix: "/registro-pedido", image: "/og-registro-pedido.jpg" },
  { key: "registro-cliente", prefix: "/registro-cliente", image: "/og-registro-cliente.jpg" },
  { key: "catalogo", prefix: "/catalogo", image: "/og-catalogo.jpg" },
  // Vitrina pública sin precios ni mención a ChicBags (ver ShowcaseCatalog):
  // reusa la foto del catálogo normal porque no hay una propia sin marca
  // todavía — reemplazar /og-catalogo.jpg si se necesita una sin el logo.
  { key: "vitrina", prefix: "/vitrina", image: "/og-catalogo.jpg" },
];
const DEFAULT_ROUTE_KEY = "default";
const DEFAULT_ROUTE_IMAGE = "/chicBags.jpeg";
const DEFAULT_ROUTE_META = { title: "ChicBags", description: "Tu tienda de confianza" };

// Etiqueta/ruta para mostrar en el panel admin (el título/descripción sí
// vienen de la base de datos).
const ROUTE_META_ADMIN_INFO = {
  default: { label: "Inicio", path: "/" },
  "registro-pedido": { label: "Registrar pedido", path: "/registro-pedido" },
  "registro-cliente": { label: "Registro de cliente", path: "/registro-cliente" },
  "regularizacion-separaciones": { label: "Regularización de Separaciones", path: "/regularizacion-separaciones" },
  catalogo: { label: "Catálogo", path: "/catalogo" },
  vitrina: { label: "Vitrina (sin precios)", path: "/vitrina" },
};

app.get("/api/route-meta", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT route_key, title, description FROM route_meta ORDER BY route_key");
  res.json(
    rows.map((r) => ({
      key: r.route_key,
      label: ROUTE_META_ADMIN_INFO[r.route_key]?.label ?? r.route_key,
      path: ROUTE_META_ADMIN_INFO[r.route_key]?.path ?? `/${r.route_key}`,
      title: r.title,
      description: r.description,
    }))
  );
});

app.put("/api/route-meta/:key", requireAuth, async (req, res) => {
  const { title, description } = req.body;
  if (!title?.trim() || !description?.trim()) {
    return res.status(400).json({ error: "Completa el título y la descripción" });
  }
  const { rows } = await pool.query(
    "UPDATE route_meta SET title = $1, description = $2 WHERE route_key = $3 RETURNING *",
    [title.trim(), description.trim(), req.params.key]
  );
  if (rows.length === 0) return res.status(404).json({ error: "No existe esa ruta" });
  res.json({ key: rows[0].route_key, title: rows[0].title, description: rows[0].description });
});

// Plantillas de los mensajes de WhatsApp (registro de pedido, aviso de
// estado, registro de cliente) — GET público porque las páginas que arman
// esos links (registro de pedido, registro de cliente) no siempre tienen
// sesión de admin; solo editarlas requiere sesión.
const MESSAGE_TEMPLATE_KEYS = [
  "order_registration",
  "order_registration_separacion",
  "order_registration_contraentrega",
  "order_status_update",
  "separation_deadline_notice",
  "order_balance_notice",
  "order_balance_notice_cod",
  "customer_registration",
  "customer_account_registration",
];

app.get("/api/message-templates", async (req, res) => {
  const { rows } = await pool.query("SELECT template_key, template FROM message_templates ORDER BY template_key");
  res.json(rows.map((r) => ({ key: r.template_key, template: r.template })));
});

app.put("/api/message-templates/:key", requireAuth, async (req, res) => {
  const { key } = req.params;
  const { template } = req.body;
  if (!MESSAGE_TEMPLATE_KEYS.includes(key)) {
    return res.status(400).json({ error: "Plantilla inválida" });
  }
  if (!template?.trim()) {
    return res.status(400).json({ error: "La plantilla no puede quedar vacía" });
  }
  const { rows } = await pool.query(
    "UPDATE message_templates SET template = $1 WHERE template_key = $2 RETURNING *",
    [template, key]
  );
  if (rows.length === 0) return res.status(404).json({ error: "Plantilla no encontrada" });
  res.json({ key: rows[0].template_key, template: rows[0].template });
});

const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const replaceMetaContent = (html, selectorRegex, value) => html.replace(selectorRegex, (_match, before, after) => `${before}${escapeHtml(value)}${after}`);

// Para meta description no hace falta HTML, solo el texto — la descripción
// de un producto se escribe libre, así que se limpian etiquetas por si
// tuviera alguna.
const stripHtml = (s) => (s ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

// En producción, este mismo servicio sirve la web ya compilada (dist/) y
// resuelve las rutas del cliente (React Router) devolviendo el index.html,
// con los metadatos de la ruta ya reemplazados.
if (existsSync(DIST_DIR)) {
  // { index: false } para que también pase por acá la ruta "/" y le
  // calculemos su og:url real, en vez de que express.static la sirva tal
  // cual desde disco (sin pasar por el reemplazo de abajo).
  app.use(express.static(DIST_DIR, { index: false }));

  let indexHtmlTemplate = null;

  app.get(/^(?!\/api\/).*/, async (req, res) => {
    if (!indexHtmlTemplate) {
      indexHtmlTemplate = await readFile(path.join(DIST_DIR, "index.html"), "utf-8");
    }
    const origin = `${req.protocol}://${req.get("host")}`;
    const url = `${origin}${req.originalUrl}`;

    // Un link de producto (/producto/:id) muestra su propia foto/título al
    // compartirse (WhatsApp, etc.) en vez del logo genérico de ROUTE_KEYS —
    // no encaja en ese sistema porque cada producto necesita su propia
    // imagen y título, no uno fijo compartido por toda la ruta.
    const productMatch = req.path.match(/^\/producto\/(\d+)(?:\/|$)/);
    let meta = null;
    let image = null;
    if (productMatch) {
      const { rows: productRows } = await pool.query(
        "SELECT name, description, image, visible FROM products WHERE id = $1",
        [Number(productMatch[1])]
      );
      const product = productRows[0];
      // Un producto oculto no tiene página de detalle pública (ver
      // ProductDetail.tsx) — tampoco le corresponde una vista previa propia.
      if (product && product.visible) {
        const description = stripHtml(product.description).slice(0, 200) || DEFAULT_ROUTE_META.description;
        meta = { title: `${product.name} — ChicBags`, description };
        image = product.image
          ? `${origin}/product-images/og/${encodeURIComponent(product.image)}`
          : `${origin}${DEFAULT_ROUTE_IMAGE}`;
      }
    }

    if (!meta) {
      const matchedRoute = ROUTE_KEYS.find((r) => req.path.startsWith(r.prefix));
      const routeKey = matchedRoute?.key ?? DEFAULT_ROUTE_KEY;
      const { rows: metaRows } = await pool.query("SELECT title, description FROM route_meta WHERE route_key = $1", [routeKey]);
      meta = {
        title: metaRows[0]?.title ?? DEFAULT_ROUTE_META.title,
        description: metaRows[0]?.description ?? DEFAULT_ROUTE_META.description,
      };
      const routeImage = matchedRoute?.image ?? DEFAULT_ROUTE_IMAGE;
      image = routeImage.startsWith("http") ? routeImage : `${origin}${routeImage}`;
    }

    let html = indexHtmlTemplate;
    html = replaceMetaContent(html, /(<title>)[^<]*(<\/title>)/, meta.title);
    html = replaceMetaContent(html, /(<meta name="description" content=")[^"]*(")/, meta.description);
    html = replaceMetaContent(html, /(<meta property="og:title" content=")[^"]*(")/, meta.title);
    html = replaceMetaContent(html, /(<meta property="og:description" content=")[^"]*(")/, meta.description);
    html = replaceMetaContent(html, /(<meta property="og:image" content=")[^"]*(")/, image);
    html = replaceMetaContent(html, /(<meta property="og:url" content=")[^"]*(")/, url);
    html = replaceMetaContent(html, /(<meta name="twitter:title" content=")[^"]*(")/, meta.title);
    html = replaceMetaContent(html, /(<meta name="twitter:description" content=")[^"]*(")/, meta.description);
    html = replaceMetaContent(html, /(<meta name="twitter:image" content=")[^"]*(")/, image);

    res.set("Content-Type", "text/html");
    res.send(html);
  });
}

app.use((err, req, res, next) => {
  if (err) return res.status(400).json({ error: err.message });
  next();
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`API de ChicBags corriendo en http://localhost:${PORT}`);
});
