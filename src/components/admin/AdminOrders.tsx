import { Fragment, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArchiveRestore, CalendarSearch, Check, ChevronDown, ChevronUp, ClipboardList, ExternalLink, FileText, Flag, MessageCircle, Loader2, PackageCheck, Pencil, Plus, Printer, Search, Trash2, Truck, Unlock, Upload, Warehouse, X } from "lucide-react";
import {
  AdminOrder, ChargeType, DeliveryType, OrderItem, OrderStatus, PaymentInput, Service,
  addOrderItem, deleteOrder, deleteOrderItem, emitBoleta, fetchDeliveryCornerLogos, fetchOrders, fetchServices, fetchSettings,
  fetchWarehouseLocations, liberateOrder, markOrderAccumulating,
  markOrderDelivered, markOrderReadyForDelivery, markOrderWarehouseSeparated, registerPayment, releaseOrderAccumulating,
  sendOrderStatusWhatsApp, updateOrderChargeType, updateOrderItemColor, updateOrderItemDiscount, updateOrderItemQuantity, updateOrderReceipt,
  updateOrderServiceItem, updateOrderWarehouseLocation,
  uploadImage,
} from "@/lib/api";
import { productImageUrl } from "@/lib/images";
import { useProducts } from "@/context/ProductContext";
import { Product, ProductColor } from "@/context/CartContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import Pagination from "@/components/admin/Pagination";
import ProductOrderPicker from "@/components/ProductOrderPicker";
import ServiceOrderPicker from "@/components/ServiceOrderPicker";

// Fecha de creación del pedido en el listado: solo día/mes, para no ocupar
// tanto espacio en la tabla.
const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString("es-PE", { day: "2-digit", month: "2-digit" });

// A diferencia de formatDate (para momentos reales, como cuándo se creó el
// pedido), esta es para fechas de calendario sin hora (fecha de pago, plazo
// de separación) guardadas en UTC medianoche — se muestran también en UTC
// para que no se corran un día según la zona horaria del navegador.
const formatDateOnly = (iso: string) =>
  new Date(iso).toLocaleDateString("es-PE", { dateStyle: "medium", timeZone: "UTC" });

// Igual que formatDateOnly pero corto (dd/MM), para el reporte impreso de
// Separación. Se arma a mano (no con Intl) para garantizar el cero a la
// izquierda siempre, sin depender de qué tan completos estén los datos de
// localización del navegador.
const formatDayMonth = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

// Fecha y hora completas en zona horaria de Lima — para el reporte de
// separación, donde sí importa el momento exacto (no solo día/mes como en
// formatDate, que es para la columna angosta de la tabla principal).
const formatFullDateTime = (iso: string) =>
  new Date(iso).toLocaleString("es-PE", { dateStyle: "medium", timeStyle: "short", timeZone: "America/Lima" });

// Días calendario completos desde la fecha de compra hasta ahora.
const daysSince = (iso: string) => Math.floor((Date.now() - new Date(iso).getTime()) / (1000 * 60 * 60 * 24));

// OJO: no usar toISOString() acá — convierte a UTC, y Perú (UTC-5) ya está
// "mañana" en UTC después de las 7pm, lo que adelantaba la fecha por defecto
// un día en pagos registrados de noche.
const toLocalDateStr = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

const todayDate = () => toLocalDateStr(new Date());

const PAYMENT_SOURCES = ["Yape", "Plin", "Otro"];
// Respaldo mientras se carga la configuración real desde el servidor
// (Admin > Configuración > Pedidos).
const FALLBACK_NEAR_SEPARATION_DEADLINE_DAYS = 13;
const FALLBACK_SEPARATION_DAYS = 15;
const PAGE_SIZE = 20;

const matchesOrder = (order: AdminOrder, query: string) => {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [String(order.id), order.customerName, order.customerDocument, order.sellerName, order.status, order.type]
    .some((field) => (field ?? "").toLowerCase().includes(q));
};

// Perú no observa horario de verano (offset fijo UTC-5), así que basta con
// restar 5h para ubicar cualquier instante en su día calendario limeño. Se
// usa para que "N días" se cuenten por día calendario y no por horas
// exactas transcurridas (evita que la banderita se encienda o el plazo se
// mueva solo por la hora del día en que se registró el pago).
const limaCalendarDayStart = (date: Date) => {
  const LIMA_OFFSET_MS = 5 * 60 * 60 * 1000;
  const shifted = new Date(date.getTime() - LIMA_OFFSET_MS);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
};

// Alerta visual: pedidos "Separación"/"Separado en almacén" a los que les
// quedan separationDays - nearSeparationDeadlineDays días calendario o
// menos para su separationDeadline (o que ya lo pasaron) y todavía tienen
// saldo pendiente — para verlos de un vistazo antes de que se cumpla el
// plazo. Se basa en separationDeadline (no en "días desde el primer pago")
// a propósito: ese campo es la fuente real de verdad y respeta cualquier
// extensión del plazo, automática (al agregar un ítem) o manual. Un pedido
// ya pagado del todo (remaining = 0) no se marca, aunque siga técnicamente
// en ese estado.
const isNearSeparationDeadline = (order: AdminOrder, separationDays: number, nearSeparationDeadlineDays: number) => {
  const status = order.status.toLowerCase();
  if (!status.includes("separac") && !status.includes("separad")) return false;
  if (!order.separationDeadline) return false;
  const daysUntilDeadline =
    (limaCalendarDayStart(new Date(order.separationDeadline)) - limaCalendarDayStart(new Date())) / (1000 * 60 * 60 * 24);
  const warnWithinDays = separationDays - nearSeparationDeadlineDays;
  if (daysUntilDeadline > warnWithinDays) return false;
  const paid = order.payments.reduce((sum, p) => sum + p.amount, 0);
  return order.total - paid > 0;
};

// Los tres estados de "separado" que cubre el botón de reporte: a la espera
// de pago, ya ubicado en almacén, o guardado a propósito para acumular con
// otro pedido del mismo cliente antes de despachar.
const SEPARATION_REPORT_STATUSES: OrderStatus[] = [
  "Separación",
  "Separado en almacén",
  "Pendiente de envío en almacén por acumulación",
];

// Link de reseña por producto (ver POST /api/product-reviews en
// server/index.js): el servidor exige que el pedido ya esté "Entregado a
// delivery" para aceptar la valoración, así que el botón para mandarlo por
// WhatsApp solo tiene sentido ahí — no tiene caso ofrecerlo antes.
const buildProductReviewWhatsAppLink = (order: AdminOrder, item: OrderItem) => {
  const digits = order.customerMobile.replace(/\D/g, "");
  const phone = digits.startsWith("51") ? digits : `51${digits}`;
  const reviewUrl = `${window.location.origin}/resena-producto/${order.customerId}/${item.productId}`;
  const message = `Hola ${order.customerName.split(" ")[0]}, ¿qué te pareció tu ${item.productName}? Déjanos tu reseña acá: ${reviewUrl}`;
  return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
};

// Misma regla que decide si en la fila expandida se muestra el botón
// "Emitir boleta"/"Reintentar" (vs. el badge de aceptada o el spinner de
// pendiente) — reusada también para decidir qué filas se pueden marcar por
// checkbox, así nunca se selecciona un pedido que el backend igual
// rechazaría con 409 ("ya tiene una boleta emitida").
const canEmitBoleta = (order: AdminOrder) => {
  if (order.status === "Registrado") return false;
  if (!order.boleta) return true;
  return order.boleta.status === "rechazado" || order.boleta.status === "error_envio";
};

// Mismo offset fijo (Perú no tiene horario de verano) que limaCalendarDayStart
// de arriba — usado para agrupar pedidos "por día"/"por mes" según la fecha
// de su último pago, sin depender de la zona horaria del navegador del admin.
const limaDateKey = (iso: string, mode: "dia" | "mes") => {
  const LIMA_OFFSET_MS = 5 * 60 * 60 * 1000;
  const shifted = new Date(new Date(iso).getTime() - LIMA_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  if (mode === "mes") return `${year}-${month}`;
  return `${year}-${month}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
};

const lastPaymentDate = (order: AdminOrder): Date | null =>
  order.payments.length === 0 ? null : new Date(Math.max(...order.payments.map((p) => new Date(p.createdAt).getTime())));

const STATUS_BADGE_CLASS: Record<OrderStatus, string> = {
  "Registrado": "bg-muted text-muted-foreground",
  "Separación": "bg-amber-500/10 text-amber-600",
  "Separado en almacén": "bg-sky-500/10 text-sky-600",
  "Pendiente de envío en almacén por acumulación": "bg-violet-500/10 text-violet-600",
  "Pendiente de envío": "bg-primary/10 text-primary",
  "Listo para delivery": "bg-purple-500/10 text-purple-600",
  "Entregado a delivery": "bg-emerald-500/10 text-emerald-600",
  "Liberado": "bg-destructive/10 text-destructive",
};

// Mismo orden del ciclo de vida, para el filtro por estado del panel.
const ORDER_STATUSES: OrderStatus[] = [
  "Registrado",
  "Separación",
  "Separado en almacén",
  "Pendiente de envío en almacén por acumulación",
  "Pendiente de envío",
  "Listo para delivery",
  "Entregado a delivery",
  "Liberado",
];

// Solo estos tipos de delivery piden vía de envío (terrestre/aéreo) — misma
// regla que en el registro de cliente/pedido.
const DELIVERY_MODE_TYPES = ["Shalom", "Olva"];
// Los "motorizado" reparten a domicilio: en el reporte de envío muestran
// distrito + dirección exacta en vez de la ubicación completa, y no
// necesitan la fila de Documento.
const ADDRESS_TYPES = ["Motorizado Express", "Motorizado Delivery"];
// Los que reparten por agencia/courier: antes de marcarlos "Entregado a
// delivery" hace falta subir el recibo del envío (mismo requisito del
// servidor, repetido acá para deshabilitar el botón en vez de solo
// mostrar el error después de intentarlo) — salvo que Admin > Configuración
// tenga apagado settings.requireDeliveryReceipt (ver más abajo).
const COURIER_DELIVERY_TYPES = ["Shalom", "Olva", "Marvisur"];

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Respaldo fijo mientras Admin > Tipos de delivery no tenga un logo
// configurado para Motorizado Delivery/Express (rojo para Pitaya, verde
// para Express — así se distingue de un vistazo qué motorizado le toca a
// cada paquete apilado). Olva no tiene respaldo fijo: no imprime nada hasta
// que se suba un logo.
const STATIC_MOTO_ICON_FALLBACK: Partial<Record<DeliveryType, string>> = {
  "Motorizado Delivery": "/motorizadoDelivery.png",
  "Motorizado Express": "/motorizadoExpress.png",
};

// El logo configurado (subido desde Admin > Tipos de delivery) manda si
// existe; si no, cae al respaldo fijo de arriba (solo para los dos
// motorizados, ver comentario de STATIC_MOTO_ICON_FALLBACK).
const cornerLogoSrc = (deliveryType: DeliveryType, cornerLogos: Record<string, string>) => {
  const configured = cornerLogos[deliveryType];
  if (configured) return productImageUrl(configured);
  return STATIC_MOTO_ICON_FALLBACK[deliveryType] ?? "";
};

// Reglas comunes a los dos reportes; el tamaño de página va aparte porque
// cada uno usa uno distinto (A6 horizontal para el de envío, A5 vertical
// para el de separación).
const PRINT_BASE_STYLES = `
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; color: #111; margin: 0; }
`;

// Reporte para pedidos "Pendiente de envío"/"Listo para delivery"/
// "Entregado a delivery" (ya pagados): datos de entrega del cliente,
// listos para pegar en el paquete.
// Vía (si aplica, Terrestre/Aéreo) va en la esquina superior izquierda y el
// número de pedido en la superior derecha; el resto son filas fijas:
// Delivery (tipo + agencia), Ubicación/Documento (o, si es "motorizado",
// Distrito + Dirección en su lugar y sin Documento), Nombre, Celular.
const buildShippingLabelHtml = (order: AdminOrder, cornerLogos: Record<string, string>, deliveryLabels: Record<string, string>) => {
  const showMode = DELIVERY_MODE_TYPES.includes(order.customerDeliveryType);
  const isMotorized = ADDRESS_TYPES.includes(order.customerDeliveryType);
  const paid = order.payments.reduce((sum, p) => sum + p.amount, 0);
  const remaining = order.total - paid;
  const showCobrar = order.chargeType === "Contraentrega" && remaining > 0;
  // El QR de Yape es para que pague el mismo motorizado (Motorizado
  // Delivery); las agencias/courier cobran en efectivo al entregar, así que
  // no tiene sentido mostrárselo a ellas.
  const showYapeQr = showCobrar && !COURIER_DELIVERY_TYPES.includes(order.customerDeliveryType);
  const cornerLogo = cornerLogoSrc(order.customerDeliveryType, cornerLogos);
  const deliveryLabel = deliveryLabels[order.customerDeliveryType] || order.customerDeliveryType;
  // Si el cliente registró que otra persona recibe sus envíos y esos datos
  // están completos, la etiqueta final (Pendiente de envío en adelante) va
  // con los datos de quien recepciona en vez de los del cliente — a quien
  // entrega le sirve más el nombre/celular de quien realmente va a abrir
  // la puerta, no el del titular de la cuenta.
  const usesReceiver = order.customerDifferentReceiver && order.customerReceiverName.trim() !== "";
  const recipientName = usesReceiver ? order.customerReceiverName : order.customerName;
  const recipientDocumentType = usesReceiver ? order.customerReceiverDocumentType : order.customerDocumentType;
  const recipientDocumentNumber = usesReceiver ? order.customerReceiverDocumentNumber : order.customerDocumentNumber;
  const recipientMobile = usesReceiver ? order.customerReceiverMobile : order.customerMobile;
  const rows: [string, string][] = [
    ["Delivery", order.customerAgency ? `${deliveryLabel} - ${order.customerAgency}` : deliveryLabel],
    ...(isMotorized
      ? ([
          ["Distrito", order.customerDistrict],
          ["Dirección", order.customerAddress],
        ] as [string, string][])
      : ([["Ubicación", `${order.customerDepartment} - ${order.customerProvince} - ${order.customerDistrict}`]] as [string, string][])),
    ...(isMotorized ? [] : ([["Documento", `${recipientDocumentType} - ${recipientDocumentNumber}`]] as [string, string][])),
    [usesReceiver ? "Nombre (recepciona)" : "Nombre", recipientName],
    [usesReceiver ? "Celular (recepciona)" : "Celular", recipientMobile],
  ];
  // Solo productos (sin servicios, que no tienen color) — código, cantidad
  // y color de cada ítem, para armar el paquete sin tener que abrir el
  // pedido en el panel.
  const productItems = order.items.filter((item) => item.serviceId === null);
  return `
    <html>
      <head>
        <meta charset="utf-8" />
        <title>Pedido P${order.id}</title>
        <style>
          @page { size: A6 landscape; margin: 8mm; }
          ${PRINT_BASE_STYLES}
          body { position: relative; min-height: 89mm; }
          .logo { display: block; margin: 0 auto 6px; width: 20mm; height: 20mm; border-radius: 9999px; object-fit: cover; }
          .via-corner { position: absolute; top: 0; left: 0; font-size: 12px; font-weight: 700; color: #444; }
          .via-corner-icon { position: absolute; top: 0; left: 0; width: 14mm; height: 14mm; object-fit: contain; }
          .order-corner { position: absolute; top: 0; right: 0; font-size: 16px; font-weight: 800; }
          table { width: 100%; border-collapse: collapse; font-size: 17px; }
          td { padding: 4px 4px; border-bottom: 1px solid #ddd; vertical-align: top; }
          td:first-child { font-weight: 700; width: 38%; color: #444; }
          .cobrar { font-size: 18px; font-weight: 800; text-align: center; margin-top: 8px; }
          .items-list { font-size: 11px; line-height: 1.3; color: #333; margin-top: 6px; }
          .items-list div { margin: 1px 0; break-inside: avoid; }
          .items-list.two-col { column-count: 2; column-gap: 8px; }
          .yape-qr { position: absolute; right: 0; bottom: 0; width: 24mm; height: 24mm; object-fit: contain; }
          .corner-logo { position: absolute; left: 0; bottom: 2mm; width: 20mm; height: 20mm; object-fit: contain; }
        </style>
      </head>
      <body>
        ${
          showMode && order.customerDeliveryMode
            ? order.customerDeliveryMode === "Aéreo"
              ? `<img class="via-corner-icon" src="${window.location.origin}/via-aerea.png" alt="Vía Aérea" />`
              : `<div class="via-corner">Vía: ${escapeHtml(order.customerDeliveryMode)}</div>`
            : ""
        }
        <div class="order-corner">Pedido P${order.id}</div>
        <img class="logo" src="${window.location.origin}/chicBags.jpeg" alt="ChicBags" />
        <table>
          ${rows.map(([label, value]) => `<tr><td>${escapeHtml(label)}</td><td>${escapeHtml(value)}</td></tr>`).join("")}
        </table>
        ${showCobrar ? `<div class="cobrar">Cobrar: S/.${remaining.toFixed(2)}</div>` : ""}
        ${
          productItems.length > 0
            ? `<div class="items-list${productItems.length > 2 ? " two-col" : ""}" style="margin-left: ${
                cornerLogo ? "20mm" : "4mm"
              }; margin-right: ${showYapeQr ? "24mm" : "4mm"};">${productItems
                .map((item) => `<div>${escapeHtml(item.productCode || "—")} · x${item.quantity} · ${escapeHtml(item.colorName || "—")}</div>`)
                .join("")}</div>`
            : ""
        }
        ${showYapeQr ? `<img class="yape-qr" src="${window.location.origin}/yapeChicBags.jpg" alt="QR Yape ChicBags" />` : ""}
        ${cornerLogo ? `<img class="corner-logo" src="${cornerLogo.startsWith("http") ? cornerLogo : window.location.origin + cornerLogo}" alt="Logo" />` : ""}
      </body>
    </html>
  `;
};

// Reporte para pedidos en "Separación" (pago parcial): el número de pedido
// bien grande (lo más notorio, para ubicarlo rápido entre los demás), y
// abajo, más chico, el nombre del cliente, la fecha del primer pago y el
// detalle de cada ítem (código, modelo, color y cantidad) para identificar
// el paquete mientras espera el resto del pago.
const buildSeparationLabelHtml = (order: AdminOrder) => {
  const firstPaymentDate = order.payments.length > 0 ? order.payments[0].createdAt : null;
  return `
  <html>
    <head>
      <meta charset="utf-8" />
      <title>Pedido P${order.id}</title>
      <style>
        @page { size: A5 portrait; margin: 14mm; }
        ${PRINT_BASE_STYLES}
        body { height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: space-between; text-align: center; padding: 20mm 0; }
        .order-number { font-size: 220px; font-weight: 800; }
        .customer-name { font-size: 40px; font-weight: 600; margin-bottom: 10px; }
        .payment-date { font-size: 24px; color: #333; margin-bottom: 10px; }
        .items { font-size: 28px; color: #333; }
        .items div { margin: 2px 0; }
      </style>
    </head>
    <body>
      <div></div>
      <div class="order-number">${order.id}</div>
      <div>
        <div class="customer-name">${escapeHtml(order.customerName)}</div>
        ${firstPaymentDate ? `<div class="payment-date">Primer pago: ${formatDayMonth(firstPaymentDate)}</div>` : ""}
        <div class="items">
          ${order.items
            .map(
              (item) =>
                `<div>${escapeHtml(item.productCode || "—")} · ${escapeHtml(item.productName)}${
                  item.colorName ? ` · ${escapeHtml(item.colorName)}` : ""
                } · x${item.quantity}</div>`
            )
            .join("")}
        </div>
      </div>
    </body>
  </html>
`;
};

// Reporte imprimible del botón "Reporte de separación" — A4 vertical, una
// fila por pedido, mismas columnas que el modal en pantalla.
const buildSeparationReportHtml = (orders: AdminOrder[]) => {
  const rows = orders
    .map((order) => {
      const paid = order.payments.reduce((sum, p) => sum + p.amount, 0);
      const lastPay = lastPaymentDate(order);
      return `
        <tr>
          <td>P${order.id}</td>
          <td>${formatFullDateTime(order.createdAt)}</td>
          <td>${lastPay ? formatFullDateTime(lastPay.toISOString()) : "—"}</td>
          <td>${escapeHtml(order.customerName)}</td>
          <td class="num">${daysSince(order.createdAt)}</td>
          <td class="num">S/.${order.total.toFixed(2)}</td>
          <td class="num">S/.${paid.toFixed(2)}</td>
          <td class="num">S/.${(order.total - paid).toFixed(2)}</td>
        </tr>`;
    })
    .join("");
  return `
  <html>
    <head>
      <meta charset="utf-8" />
      <title>Reporte de separación</title>
      <style>
        @page { size: A4 landscape; margin: 12mm; }
        ${PRINT_BASE_STYLES}
        h1 { font-size: 18px; margin: 0 0 4px; }
        .subtitle { font-size: 12px; color: #555; margin: 0 0 12px; }
        table { width: 100%; border-collapse: collapse; font-size: 11px; }
        th, td { padding: 5px 6px; border-bottom: 1px solid #ddd; text-align: left; }
        th { font-size: 10px; text-transform: uppercase; color: #555; border-bottom: 2px solid #999; }
        td.num, th.num { text-align: right; }
      </style>
    </head>
    <body>
      <h1>Reporte de separación</h1>
      <div class="subtitle">${orders.length} pedido(s) · generado el ${formatFullDateTime(new Date().toISOString())}</div>
      <table>
        <thead>
          <tr>
            <th>Pedido</th><th>Fecha de compra</th><th>Último pago</th><th>Cliente</th>
            <th class="num">Días</th><th class="num">Total</th><th class="num">Pagado</th><th class="num">Restante</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </body>
  </html>
`;
};

const printSeparationReport = (orders: AdminOrder[]) => {
  const printWindow = window.open("", "_blank", "width=900,height=1000");
  if (!printWindow) {
    toast.error("El navegador bloqueó la ventana de impresión");
    return;
  }
  printWindow.document.write(buildSeparationReportHtml(orders));
  printWindow.document.close();
  printWindow.onload = () => {
    printWindow.focus();
    printWindow.print();
  };
};

const printOrder = (order: AdminOrder, cornerLogos: Record<string, string>, deliveryLabels: Record<string, string>) => {
  const html =
    order.status === "Pendiente de envío" ||
    order.status === "Listo para delivery" ||
    order.status === "Entregado a delivery" ||
    order.status === "Pendiente de envío en almacén por acumulación"
      ? buildShippingLabelHtml(order, cornerLogos, deliveryLabels)
      : buildSeparationLabelHtml(order);
  const printWindow = window.open("", "_blank", "width=600,height=800");
  if (!printWindow) {
    toast.error("El navegador bloqueó la ventana de impresión");
    return;
  }
  printWindow.document.write(html);
  printWindow.document.close();
  printWindow.onload = () => {
    printWindow.focus();
    printWindow.print();
  };
};

// Deja cambiar el color de un ítem ya registrado. Si el producto sigue en
// el catálogo, ofrece sus colores actuales (con el stock de cada uno) en
// un select; si no, un texto libre. El servidor es quien ajusta el stock
// (devuelve el del color anterior, descuenta el del nuevo).
const ItemColorEditor = ({ orderId, item }: { orderId: number; item: OrderItem }) => {
  const queryClient = useQueryClient();
  const { products } = useProducts();
  const [editing, setEditing] = useState(false);
  const [color, setColor] = useState(item.colorName);

  const product = item.productId !== null ? products.find((p) => p.id === item.productId) : undefined;

  const mutation = useMutation({
    mutationFn: (colorName: string) => updateOrderItemColor(orderId, item.id, colorName),
    onSuccess: () => {
      toast.success("Color actualizado");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
      queryClient.invalidateQueries({ queryKey: ["products"] });
      setEditing(false);
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo cambiar el color"),
  });

  if (!editing) {
    return (
      <span className="inline-flex items-center gap-1.5">
        {item.colorName}
        <button
          type="button"
          onClick={() => {
            setColor(item.colorName);
            setEditing(true);
          }}
          className="text-muted-foreground hover:text-primary"
          aria-label="Cambiar color"
        >
          <Pencil className="w-3 h-3" />
        </button>
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5">
      {product ? (
        <select
          value={color}
          onChange={(e) => setColor(e.target.value)}
          className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
        >
          {(product.colors ?? []).map((c) => (
            <option key={c.name} value={c.name}>{c.name} · {c.stock}</option>
          ))}
        </select>
      ) : (
        <Input value={color} onChange={(e) => setColor(e.target.value)} className="h-7 w-24 text-xs px-2" />
      )}
      <button
        type="button"
        onClick={() => mutation.mutate(color)}
        disabled={mutation.isPending || !color.trim()}
        className="text-primary hover:text-primary/80 disabled:opacity-50"
        aria-label="Guardar color"
      >
        <Check className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        onClick={() => setEditing(false)}
        className="text-muted-foreground hover:text-destructive"
        aria-label="Cancelar"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </span>
  );
};

// Deja editar el descuento de un producto ya agregado a un pedido, o
// quitarlo del todo (devuelve el stock) — los servicios no se editan acá
// (ahí lo editable es la cantidad, con ServiceItemEditor).
const ProductDiscountEditor = ({ orderId, item }: { orderId: number; item: OrderItem }) => {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [discount, setDiscount] = useState(item.discount);

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["orders"] });
    queryClient.invalidateQueries({ queryKey: ["products"] });
  };

  const updateMutation = useMutation({
    mutationFn: (d: number) => updateOrderItemDiscount(orderId, item.id, d),
    onSuccess: () => {
      toast.success("Descuento actualizado");
      invalidate();
      setEditing(false);
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo actualizar el descuento"),
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteOrderItem(orderId, item.id),
    onSuccess: () => {
      toast.success("Producto quitado del pedido");
      invalidate();
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo quitar el producto"),
  });

  const handleRemove = () => {
    if (!confirm(`¿Quitar "${item.productName}" del pedido? Se devolverá el stock.`)) return;
    deleteMutation.mutate();
  };

  if (editing) {
    return (
      <span className="inline-flex items-center gap-1.5 justify-end">
        <Input
          type="number"
          min={0}
          step={0.5}
          value={discount}
          onChange={(e) => setDiscount(e.target.valueAsNumber)}
          className="h-7 w-16 text-xs px-1 text-right"
        />
        <button
          type="button"
          onClick={() => updateMutation.mutate(Number.isFinite(discount) ? discount : 0)}
          disabled={updateMutation.isPending}
          className="text-primary hover:text-primary/80 disabled:opacity-50"
          aria-label="Guardar descuento"
        >
          <Check className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="text-muted-foreground hover:text-destructive"
          aria-label="Cancelar"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 justify-end">
      {item.discount > 0 ? `S/.${item.discount.toFixed(2)}` : "—"}
      <button
        type="button"
        onClick={() => {
          setDiscount(item.discount);
          setEditing(true);
        }}
        className="text-muted-foreground hover:text-primary"
        aria-label="Editar descuento"
      >
        <Pencil className="w-3 h-3" />
      </button>
      <button
        type="button"
        onClick={handleRemove}
        disabled={deleteMutation.isPending}
        className="text-muted-foreground hover:text-destructive"
        aria-label="Quitar producto"
      >
        <Trash2 className="w-3 h-3" />
      </button>
    </span>
  );
};

// Deja editar la cantidad de un producto ya agregado a un pedido. En un
// pedido normal el servidor ajusta el stock del color por la diferencia
// (descuenta si sube, devuelve si baja — rechaza si no alcanza el stock).
const ProductQuantityEditor = ({ orderId, item }: { orderId: number; item: OrderItem }) => {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [quantity, setQuantity] = useState(item.quantity);

  const updateMutation = useMutation({
    mutationFn: (q: number) => updateOrderItemQuantity(orderId, item.id, q),
    onSuccess: () => {
      toast.success("Cantidad actualizada");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
      queryClient.invalidateQueries({ queryKey: ["products"] });
      setEditing(false);
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo actualizar la cantidad"),
  });

  if (editing) {
    return (
      <span className="inline-flex items-center gap-1.5 justify-end">
        <Input
          type="number"
          min={1}
          value={quantity}
          onChange={(e) => setQuantity(e.target.valueAsNumber)}
          className="h-7 w-14 text-xs px-1 text-right"
        />
        <button
          type="button"
          onClick={() => updateMutation.mutate(quantity)}
          disabled={updateMutation.isPending || !Number.isInteger(quantity) || quantity <= 0}
          className="text-primary hover:text-primary/80 disabled:opacity-50"
          aria-label="Guardar cantidad"
        >
          <Check className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="text-muted-foreground hover:text-destructive"
          aria-label="Cancelar"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 justify-end">
      {item.quantity}
      <button
        type="button"
        onClick={() => {
          setQuantity(item.quantity);
          setEditing(true);
        }}
        className="text-muted-foreground hover:text-primary"
        aria-label="Editar cantidad"
      >
        <Pencil className="w-3 h-3" />
      </button>
    </span>
  );
};

// Deja editar la cantidad de un servicio ya agregado a un pedido, o
// quitarlo del todo — los productos no se editan acá (ahí lo editable es
// el color, con ItemColorEditor).
const ServiceItemEditor = ({ orderId, item }: { orderId: number; item: OrderItem }) => {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [quantity, setQuantity] = useState(item.quantity);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["orders"] });

  const updateMutation = useMutation({
    mutationFn: (q: number) => updateOrderServiceItem(orderId, item.id, { quantity: q, discount: item.discount }),
    onSuccess: () => {
      toast.success("Cantidad actualizada");
      invalidate();
      setEditing(false);
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo actualizar la cantidad"),
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteOrderItem(orderId, item.id),
    onSuccess: () => {
      toast.success("Servicio quitado del pedido");
      invalidate();
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo quitar el servicio"),
  });

  const handleRemove = () => {
    if (!confirm(`¿Quitar "${item.productName}" del pedido?`)) return;
    deleteMutation.mutate();
  };

  if (editing) {
    return (
      <span className="inline-flex items-center gap-1.5 justify-end">
        <Input
          type="number"
          min={1}
          value={quantity}
          onChange={(e) => setQuantity(e.target.valueAsNumber)}
          className="h-7 w-14 text-xs px-1 text-right"
        />
        <button
          type="button"
          onClick={() => updateMutation.mutate(quantity)}
          disabled={updateMutation.isPending || !Number.isInteger(quantity) || quantity <= 0}
          className="text-primary hover:text-primary/80 disabled:opacity-50"
          aria-label="Guardar cantidad"
        >
          <Check className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="text-muted-foreground hover:text-destructive"
          aria-label="Cancelar"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 justify-end">
      {item.quantity}
      <button
        type="button"
        onClick={() => {
          setQuantity(item.quantity);
          setEditing(true);
        }}
        className="text-muted-foreground hover:text-primary"
        aria-label="Editar cantidad"
      >
        <Pencil className="w-3 h-3" />
      </button>
      <button
        type="button"
        onClick={handleRemove}
        disabled={deleteMutation.isPending}
        className="text-muted-foreground hover:text-destructive"
        aria-label="Quitar servicio"
      >
        <Trash2 className="w-3 h-3" />
      </button>
    </span>
  );
};

const PaymentForm = ({ orderId }: { orderId: number }) => {
  const queryClient = useQueryClient();
  const [amount, setAmount] = useState("");
  const [source, setSource] = useState(PAYMENT_SOURCES[0]);
  const [sourceOther, setSourceOther] = useState("");
  const [date, setDate] = useState(todayDate);
  const [proofImage, setProofImage] = useState("");
  const [uploading, setUploading] = useState(false);

  const paymentMutation = useMutation({
    mutationFn: (data: PaymentInput) => registerPayment(orderId, data),
    onSuccess: () => {
      toast.success("Pago registrado");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
      setAmount("");
      setSource(PAYMENT_SOURCES[0]);
      setSourceOther("");
      setDate(todayDate());
      setProofImage("");
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo registrar el pago"),
  });

  const handleUpload = async (file: File) => {
    setUploading(true);
    try {
      const { filename } = await uploadImage(file);
      setProofImage(filename);
    } catch {
      toast.error("No se pudo subir la captura");
    } finally {
      setUploading(false);
    }
  };

  const handleSubmit = () => {
    const amountNumber = Number(amount);
    if (!Number.isFinite(amountNumber) || amountNumber <= 0) {
      toast.error("Ingresa un monto válido");
      return;
    }
    const finalSource = source === "Otro" ? sourceOther.trim() : source;
    if (!finalSource) {
      toast.error("Ingresa el medio de pago");
      return;
    }
    if (!proofImage) {
      toast.error("Sube la captura del pago");
      return;
    }
    paymentMutation.mutate({ amount: amountNumber, source: finalSource, date, proofImage });
  };

  return (
    <div className="flex flex-wrap items-end gap-3 p-3 rounded-md border border-dashed border-border">
      <div>
        <label className="block text-xs text-muted-foreground mb-1">Monto</label>
        <Input
          type="number"
          min={0}
          step={0.1}
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder="0.00"
          className="h-9 w-24"
        />
      </div>
      <div>
        <label className="block text-xs text-muted-foreground mb-1">Medio de pago</label>
        <select
          value={source}
          onChange={(e) => setSource(e.target.value)}
          className="flex h-9 rounded-md border border-input bg-background px-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        >
          {PAYMENT_SOURCES.map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
      </div>
      {source === "Otro" && (
        <div>
          <label className="block text-xs text-muted-foreground mb-1">¿Cuál?</label>
          <Input value={sourceOther} onChange={(e) => setSourceOther(e.target.value)} placeholder="Medio de pago" className="h-9 w-32" />
        </div>
      )}
      <div>
        <label className="block text-xs text-muted-foreground mb-1">Fecha del pago</label>
        <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="h-9" />
      </div>
      <div>
        <label className="block text-xs text-muted-foreground mb-1">Captura del pago</label>
        <label className="flex items-center gap-2 h-9 px-3 rounded-md border border-input text-sm cursor-pointer hover:bg-muted/50">
          {uploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
          {proofImage ? "Cambiar" : "Subir"}
          <input
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) handleUpload(file);
              e.target.value = "";
            }}
          />
        </label>
      </div>
      {proofImage && (
        <img src={productImageUrl(proofImage)} alt="Captura del pago" className="w-9 h-9 rounded object-cover border border-border" />
      )}
      <Button size="sm" onClick={handleSubmit} disabled={paymentMutation.isPending || uploading} className="h-9">
        {paymentMutation.isPending ? "Registrando..." : "Registrar pago"}
      </Button>
    </div>
  );
};

// Para pedidos en "Separación", "Separado en almacén" o "Pendiente de
// envío en almacén por acumulación" (los tres estados donde el producto
// físicamente vive en el almacén): elige y guarda la ubicación física
// (para control de stock/inventario), por separado del cambio de estado en
// sí — mismo criterio que ReceiptForm. Solo en "Separación" gatea un botón
// (el de "Marcar como separado en almacén", deshabilitado sin ubicación
// guardada); en los otros dos estados no hay ningún botón que gatear, pero
// igual permite corregir/cambiar la ubicación si el producto se movió de
// estante.
const WarehouseLocationForm = ({ order }: { order: AdminOrder }) => {
  const queryClient = useQueryClient();
  const { data: locations = [] } = useQuery({ queryKey: ["warehouseLocations"], queryFn: fetchWarehouseLocations });
  const [location, setLocation] = useState(order.warehouseLocation);

  const mutation = useMutation({
    mutationFn: (loc: string) => updateOrderWarehouseLocation(order.id, loc),
    onSuccess: () => {
      toast.success("Ubicación guardada");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo guardar la ubicación"),
  });

  const handleSubmit = () => {
    if (!location) {
      toast.error("Selecciona una ubicación");
      return;
    }
    mutation.mutate(location);
  };

  return (
    <div>
      <h4 className="text-xs uppercase tracking-widest text-muted-foreground mb-2">Ubicación en almacén</h4>
      <div className="flex flex-wrap items-end gap-3 p-3 rounded-md border border-dashed border-border">
        <div>
          <label className="block text-xs text-muted-foreground mb-1">Ubicación</label>
          <select
            value={location}
            onChange={(e) => setLocation(e.target.value)}
            className="flex h-9 w-48 rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            <option value="">Selecciona...</option>
            {locations.map((l) => (
              <option key={l.id} value={l.name}>{l.name}</option>
            ))}
          </select>
        </div>
        <Button size="sm" onClick={handleSubmit} disabled={mutation.isPending} className="h-9">
          {mutation.isPending ? "Guardando..." : "Guardar"}
        </Button>
      </div>
    </div>
  );
};

// Solo para pedidos con delivery Shalom/Olva/Marvisur: deja subir el
// recibo del envío (comprobante de la agencia) y una clave de rastreo
// opcional. Sin recibo, el servidor no deja marcar el pedido como
// "Entregado a delivery" (ver el botón más abajo).
const ReceiptForm = ({ order }: { order: AdminOrder }) => {
  const queryClient = useQueryClient();
  const [trackingCode, setTrackingCode] = useState(order.trackingCode);
  const [receiptImage, setReceiptImage] = useState(order.receiptImage);
  const [uploading, setUploading] = useState(false);

  const receiptMutation = useMutation({
    mutationFn: (data: { receiptImage: string; trackingCode?: string }) => updateOrderReceipt(order.id, data),
    onSuccess: () => {
      toast.success("Recibo guardado");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo guardar el recibo"),
  });

  const handleUpload = async (file: File) => {
    setUploading(true);
    try {
      const { filename } = await uploadImage(file);
      setReceiptImage(filename);
    } catch {
      toast.error("No se pudo subir el recibo");
    } finally {
      setUploading(false);
    }
  };

  const handleSubmit = () => {
    if (!receiptImage) {
      toast.error("Sube el recibo del envío");
      return;
    }
    receiptMutation.mutate({ receiptImage, trackingCode });
  };

  return (
    <div>
      <h4 className="text-xs uppercase tracking-widest text-muted-foreground mb-2">Recibo del envío</h4>
      <div className="flex flex-wrap items-end gap-3 p-3 rounded-md border border-dashed border-border">
        <div>
          <label className="block text-xs text-muted-foreground mb-1">Recibo</label>
          <label className="flex items-center gap-2 h-9 px-3 rounded-md border border-input text-sm cursor-pointer hover:bg-muted/50">
            {uploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
            {receiptImage ? "Cambiar" : "Subir"}
            <input
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) handleUpload(file);
                e.target.value = "";
              }}
            />
          </label>
        </div>
        {receiptImage && (
          <a href={productImageUrl(receiptImage)} target="_blank" rel="noopener noreferrer">
            <img
              src={productImageUrl(receiptImage)}
              alt="Recibo del envío"
              className="w-9 h-9 rounded object-cover border border-border hover:opacity-80 transition-opacity"
            />
          </a>
        )}
        <div>
          <label className="block text-xs text-muted-foreground mb-1">Clave (opcional)</label>
          <Input value={trackingCode} onChange={(e) => setTrackingCode(e.target.value)} placeholder="Clave de rastreo" className="h-9 w-40" />
        </div>
        <Button size="sm" onClick={handleSubmit} disabled={receiptMutation.isPending || uploading} className="h-9">
          {receiptMutation.isPending ? "Guardando..." : "Guardar"}
        </Button>
      </div>
    </div>
  );
};

const CHARGE_TYPES: ChargeType[] = ["Normal", "Contraentrega"];
// Los tipos de delivery donde tiene sentido elegir Contraentrega: el
// motorizado propio (Delivery, o el que manda el mismo cliente a
// recoger), o las agencias/courier — Motorizado Express queda afuera, no
// lo pidieron.
const CHARGE_TYPE_DELIVERY_TYPES = ["Motorizado Delivery", "Motorizado Cliente", "Shalom", "Olva", "Marvisur"];

// Deja elegir el tipo de cobro (Normal/Contraentrega). Contraentrega pasa
// el pedido a "Pendiente de envío" aunque tenga saldo pendiente — quien
// reparte cobra el resto al entregar — y desde ahí ya se puede imprimir la
// etiqueta como si estuviera pagado, con una línea "Cobrar" al final.
const ChargeTypeSelector = ({ order }: { order: AdminOrder }) => {
  const queryClient = useQueryClient();
  const [chargeType, setChargeType] = useState<ChargeType>(order.chargeType);

  const chargeTypeMutation = useMutation({
    mutationFn: (value: ChargeType) => updateOrderChargeType(order.id, value),
    onSuccess: () => {
      toast.success("Tipo de cobro guardado");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo guardar el tipo de cobro"),
  });

  return (
    <div>
      <h4 className="text-xs uppercase tracking-widest text-muted-foreground mb-2">Tipo de cobro</h4>
      <div className="flex flex-wrap items-center gap-3">
        <select
          value={chargeType}
          onChange={(e) => setChargeType(e.target.value as ChargeType)}
          className="flex h-9 rounded-md border border-input bg-background px-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        >
          {CHARGE_TYPES.map((t) => (
            <option key={t} value={t}>{t}</option>
          ))}
        </select>
        <Button
          size="sm"
          onClick={() => chargeTypeMutation.mutate(chargeType)}
          disabled={chargeTypeMutation.isPending || chargeType === order.chargeType}
        >
          {chargeTypeMutation.isPending ? "Guardando..." : "Guardar"}
        </Button>
        {chargeType === "Contraentrega" && (
          <p className="text-xs text-muted-foreground">
            Si el pedido tiene saldo pendiente, al guardar pasa a "Pendiente de envío" y ya se puede imprimir con el saldo a cobrar.
          </p>
        )}
      </div>
    </div>
  );
};

// Manda el estado actual del pedido por WhatsApp — antes era un link wa.me
// que había que abrir y darle "Enviar" a mano; ahora lo manda el propio
// servidor (vía la API de migo.pe) con un solo clic.
const SendStatusWhatsAppButton = ({ orderId }: { orderId: number }) => {
  const mutation = useMutation({
    mutationFn: () => sendOrderStatusWhatsApp(orderId),
    onSuccess: (result) => {
      if (result.sent) {
        toast.success("Estado enviado por WhatsApp");
        return;
      }
      // Modo semi-automático (settings.whatsappSemiAutomatic): el mensaje
      // ya está armado, falta que un admin lo mande a mano.
      if (result.phone && result.message) {
        window.open(`https://wa.me/${result.phone}?text=${encodeURIComponent(result.message)}`, "_blank");
        toast.success("Abrí WhatsApp con el mensaje listo — dale enviar para completarlo");
      }
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo enviar el mensaje"),
  });

  return (
    <Button
      onClick={() => mutation.mutate()}
      disabled={mutation.isPending}
      className="gap-2 text-white hover:opacity-90"
      style={{ backgroundColor: "#25D366" }}
    >
      <MessageCircle className="w-4 h-4" fill="white" />
      {mutation.isPending ? "Enviando..." : "Enviar estado por WhatsApp"}
    </Button>
  );
};

// Deja agregar productos a un pedido que ya existe, sin importar el tipo de
// delivery. Agregar servicios sigue solo para "Motorizado Delivery" (el
// motorizado puede volver a pasar por más mercadería antes de entregar).
const AddOrderItemsExtras = ({ order }: { order: AdminOrder }) => {
  const queryClient = useQueryClient();
  const { products } = useProducts();
  const { data: services = [] } = useQuery({ queryKey: ["services"], queryFn: fetchServices });

  const addItemMutation = useMutation({
    mutationFn: (data: Parameters<typeof addOrderItem>[1]) => addOrderItem(order.id, data),
    onSuccess: () => {
      toast.success("Ítem agregado al pedido");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
      queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "Algo salió mal"),
  });

  const handleAddProduct = (product: Product, color: ProductColor) => {
    addItemMutation.mutate({ productId: product.id, colorName: color.name, quantity: 1 });
  };

  const handleAddService = (service: Service) => {
    addItemMutation.mutate({ serviceId: service.id, quantity: 1 });
  };

  return (
    <div className="space-y-4 p-3 rounded-md border border-dashed border-border">
      <div>
        <h4 className="text-xs uppercase tracking-widest text-muted-foreground mb-2">Agregar productos</h4>
        <ProductOrderPicker products={products} onAdd={handleAddProduct} />
      </div>
      {order.customerDeliveryType === "Motorizado Delivery" && (
        <div>
          <h4 className="text-xs uppercase tracking-widest text-muted-foreground mb-2">Agregar servicios</h4>
          <ServiceOrderPicker services={services} onAdd={handleAddService} />
        </div>
      )}
    </div>
  );
};

const AdminOrders = () => {
  const queryClient = useQueryClient();
  const { data: orders = [], isLoading, isError } = useQuery({ queryKey: ["orders"], queryFn: fetchOrders });
  const { products } = useProducts();
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: fetchSettings });
  const nearSeparationDeadlineDays = settings?.nearSeparationDeadlineDays ?? FALLBACK_NEAR_SEPARATION_DEADLINE_DAYS;
  const separationDays = settings?.separationDays ?? FALLBACK_SEPARATION_DAYS;
  const { data: deliveryCornerLogos = [] } = useQuery({ queryKey: ["deliveryCornerLogos"], queryFn: fetchDeliveryCornerLogos });
  const cornerLogosMap = Object.fromEntries(deliveryCornerLogos.map((l) => [l.deliveryType, l.image]));
  const deliveryLabelMap = Object.fromEntries(deliveryCornerLogos.map((l) => [l.deliveryType, l.displayName || l.deliveryType]));
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<OrderStatus | "Todos">("Todos");
  const [page, setPage] = useState(1);
  const [salesFrom, setSalesFrom] = useState(todayDate);
  const [salesTo, setSalesTo] = useState(todayDate);
  const [selectedOrderIds, setSelectedOrderIds] = useState<Set<number>>(new Set());
  const [bulkEmitting, setBulkEmitting] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null);
  const [periodMode, setPeriodMode] = useState<"dia" | "mes">("dia");
  const [periodValue, setPeriodValue] = useState("");
  const [showSeparationReport, setShowSeparationReport] = useState(false);

  // Reporte aparte (botón "Reporte de separación"): todos los pedidos en
  // los 3 estados de separado, sin importar la búsqueda/filtro de la tabla
  // principal, del más antiguo al más reciente.
  const separationReportOrders = orders
    .filter((o) => SEPARATION_REPORT_STATUSES.includes(o.status))
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

  // Con el filtro en "Todos": primero los pedidos "Pendiente de envío"
  // (listos para despachar), luego los que tienen la banderita roja (cerca
  // del plazo de separación o ya vencido) — ambos grupos del más antiguo
  // al más reciente. El resto de estados queda después, en el orden que ya
  // traían (más reciente primero, tal como lo devuelve el backend).
  const listPriority = (order: AdminOrder) => {
    if (order.status === "Pendiente de envío") return 0;
    if (isNearSeparationDeadline(order, separationDays, nearSeparationDeadlineDays)) return 1;
    return 2;
  };
  const filteredOrders = orders
    .filter((o) => matchesOrder(o, query) && (statusFilter === "Todos" || o.status === statusFilter))
    .sort((a, b) => {
      if (statusFilter !== "Todos") return 0;
      const pa = listPriority(a);
      const pb = listPriority(b);
      if (pa !== pb) return pa - pb;
      if (pa === 2) return 0;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });
  const totalPages = Math.max(1, Math.ceil(filteredOrders.length / PAGE_SIZE));
  const pageOrders = filteredOrders.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const pageSelectableIds = pageOrders.filter(canEmitBoleta).map((o) => o.id);
  const allPageSelected = pageSelectableIds.length > 0 && pageSelectableIds.every((id) => selectedOrderIds.has(id));
  const toggleOrderSelected = (orderId: number) => {
    setSelectedOrderIds((current) => {
      const next = new Set(current);
      if (next.has(orderId)) next.delete(orderId);
      else next.add(orderId);
      return next;
    });
  };
  const toggleSelectAllPage = () => {
    setSelectedOrderIds((current) => {
      const next = new Set(current);
      pageSelectableIds.forEach((id) => (allPageSelected ? next.delete(id) : next.add(id)));
      return next;
    });
  };
  const selectedOrders = orders.filter((o) => selectedOrderIds.has(o.id));

  // Junta, para revisar antes de emitir, los pedidos sin saldo restante y ya
  // entregados a delivery cuyo último pago cae en el día/mes elegido —
  // reemplaza la selección (no la suma a checkboxes marcados manualmente
  // antes), para que el lote sea exactamente "lo que califica para esta
  // fecha". Recorre `orders` completo, no `pageOrders`: un lote "por mes"
  // cruza páginas fácilmente.
  const handlePeriodSearch = () => {
    if (!periodValue) return;
    const matches = orders.filter((o) => {
      if (o.status !== "Entregado a delivery") return false;
      const paid = o.payments.reduce((sum, p) => sum + p.amount, 0);
      if (paid < o.total) return false;
      if (!canEmitBoleta(o)) return false;
      const lastPay = lastPaymentDate(o);
      if (!lastPay) return false;
      return limaDateKey(lastPay.toISOString(), periodMode) === periodValue;
    });
    if (matches.length === 0) {
      toast.info("No se encontraron pedidos entregados y pagados en ese periodo");
      return;
    }
    setSelectedOrderIds(new Set(matches.map((o) => o.id)));
  };

  // Secuencial a propósito, nunca en paralelo: cada emisión ya reserva su
  // correlativo y llama a SUNAT de forma transaccional en el backend — una
  // a la vez evita saturar el webservice de SUNAT con llamadas concurrentes
  // bajo el mismo usuario SOL. Invalida ["orders"] después de cada pedido
  // para que el resumen/los badges se actualicen en vivo, no solo al final.
  const handleBulkEmit = async () => {
    const ids = Array.from(selectedOrderIds);
    if (ids.length === 0) return;
    setBulkEmitting(true);
    setBulkProgress({ done: 0, total: ids.length });
    const failures: { orderId: number; message: string }[] = [];
    let successCount = 0;
    for (let i = 0; i < ids.length; i++) {
      const orderId = ids[i];
      try {
        const boleta = await emitBoleta(orderId);
        if (boleta.status === "aceptado" || boleta.status === "aceptado_con_observaciones") {
          successCount++;
        } else {
          failures.push({ orderId, message: boleta.status });
        }
      } catch (err) {
        failures.push({ orderId, message: err instanceof Error ? err.message : "Error desconocido" });
      }
      setBulkProgress({ done: i + 1, total: ids.length });
      queryClient.invalidateQueries({ queryKey: ["orders"] });
    }
    setBulkEmitting(false);
    setBulkProgress(null);
    setSelectedOrderIds(new Set());
    if (failures.length === 0) {
      toast.success(`${successCount} boleta(s) emitida(s) correctamente`);
    } else {
      toast.warning(`${successCount} emitida(s), ${failures.length} con error`, {
        description: failures.map((f) => `P${f.orderId}: ${f.message}`).join(" · "),
      });
    }
  };

  // Resumen de ventas del rango de fechas elegido (por defecto, hoy): monto
  // vendido, carteras (ítems de producto, sin contar servicios) y ganancia
  // = vendido - costo de esas carteras. El costo se busca en el catálogo
  // actual por producto (no hay una "foto" del costo al momento del pedido),
  // así que si el producto ya no existe o no tiene costo cargado, esa parte
  // queda fuera y se avisa con missingCost.
  const salesSummary = orders.reduce(
    (acc, order) => {
      const day = toLocalDateStr(new Date(order.createdAt));
      if (day < salesFrom || day > salesTo) return acc;
      acc.total += order.total;
      for (const item of order.items) {
        if (item.serviceId !== null) continue;
        acc.bags += item.quantity;
        const product = item.productId !== null ? products.find((p) => p.id === item.productId) : undefined;
        if (product && product.cost != null) acc.cost += product.cost * item.quantity;
        else acc.missingCost = true;
      }
      return acc;
    },
    { total: 0, bags: 0, cost: 0, missingCost: false }
  );
  const salesProfit = salesSummary.total - salesSummary.cost;

  const handleQueryChange = (value: string) => {
    setQuery(value);
    setPage(1);
  };

  const handleStatusFilterChange = (value: OrderStatus | "Todos") => {
    setStatusFilter(value);
    setPage(1);
  };

  const deleteMutation = useMutation({
    mutationFn: deleteOrder,
    onSuccess: (_data, id) => {
      toast.success("Pedido eliminado");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
      queryClient.invalidateQueries({ queryKey: ["products"] });
      setExpandedId((current) => (current === id ? null : current));
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo eliminar el pedido"),
  });

  const handleDelete = (order: AdminOrder) => {
    const stockNote = order.type === "Pedido" ? " Se devolverá el stock descontado." : "";
    if (!confirm(`¿Eliminar el pedido P${order.id}?${stockNote}`)) return;
    deleteMutation.mutate(order.id);
  };

  const liberateMutation = useMutation({
    mutationFn: liberateOrder,
    onSuccess: () => {
      toast.success("Pedido liberado");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
      queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo liberar el pedido"),
  });

  const handleLiberar = (order: AdminOrder) => {
    const stockNote = order.type === "Pedido" ? " Se devolverá el stock descontado." : "";
    if (!confirm(`¿Liberar el pedido P${order.id}?${stockNote} Quedará marcado como Liberado.`)) return;
    liberateMutation.mutate(order.id);
  };

  const deliverMutation = useMutation({
    mutationFn: markOrderDelivered,
    onSuccess: () => {
      toast.success("Pedido marcado como entregado a delivery");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo actualizar el pedido"),
  });

  const readyForDeliveryMutation = useMutation({
    mutationFn: markOrderReadyForDelivery,
    onSuccess: () => {
      toast.success("Pedido marcado como listo para delivery");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo actualizar el pedido"),
  });

  const boletaMutation = useMutation({
    mutationFn: emitBoleta,
    onSuccess: (boleta) => {
      if (boleta.status === "aceptado") {
        toast.success(`Boleta ${boleta.serie}-${boleta.correlativo} emitida`);
      } else if (boleta.status === "aceptado_con_observaciones") {
        toast.warning(`Boleta ${boleta.serie}-${boleta.correlativo} emitida con observaciones: ${boleta.sunatResponseDescription}`);
      }
      queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : "No se pudo emitir la boleta");
      // El servidor ya deja la boleta en error_envio/rechazado antes de
      // responder con el error — hay que refrescar para que el botón pase
      // a "Reintentar" (o "Emitir boleta" de nuevo) en vez de quedarse
      // mostrando el estado anterior.
      queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
  });

  const warehouseMutation = useMutation({
    mutationFn: markOrderWarehouseSeparated,
    onSuccess: () => {
      toast.success("Pedido marcado como separado en almacén");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo actualizar el pedido"),
  });

  const accumulateMutation = useMutation({
    mutationFn: markOrderAccumulating,
    onSuccess: () => {
      toast.success("Pedido guardado en almacén por acumulación");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo actualizar el pedido"),
  });

  const releaseAccumulateMutation = useMutation({
    mutationFn: releaseOrderAccumulating,
    onSuccess: () => {
      toast.success("Pedido liberado, vuelve a Pendiente de envío");
      queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo actualizar el pedido"),
  });

  return (
    <div>
      <div className="mb-6 p-4 rounded-md border border-border bg-muted/20">
        <div className="flex flex-wrap items-end gap-3 mb-3">
          <div>
            <label className="block text-xs text-muted-foreground mb-1">Desde</label>
            <Input type="date" value={salesFrom} onChange={(e) => setSalesFrom(e.target.value)} className="h-9" />
          </div>
          <div>
            <label className="block text-xs text-muted-foreground mb-1">Hasta</label>
            <Input type="date" value={salesTo} onChange={(e) => setSalesTo(e.target.value)} className="h-9" />
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setSalesFrom(todayDate());
              setSalesTo(todayDate());
            }}
            className="h-9"
          >
            Hoy
          </Button>
        </div>
        <div className="flex flex-wrap gap-4 text-sm">
          <span className="text-muted-foreground">
            Total vendido: <span className="font-semibold text-foreground">S/.{salesSummary.total.toFixed(2)}</span>
          </span>
          <span className="text-muted-foreground">
            Carteras vendidas: <span className="font-semibold text-foreground">{salesSummary.bags}</span>
          </span>
          <span className="text-muted-foreground">
            Ganancia total: <span className="font-semibold text-foreground">S/.{salesProfit.toFixed(2)}</span>
            {salesSummary.missingCost && " (algunos productos no tienen costo cargado)"}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative w-full sm:w-72">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => handleQueryChange(e.target.value)}
              placeholder="Buscar por pedido, cliente, vendedor, estado..."
              className="pl-9"
            />
          </div>
          <select
            value={statusFilter}
            onChange={(e) => handleStatusFilterChange(e.target.value as OrderStatus | "Todos")}
            className="flex h-10 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            <option value="Todos">Todos los estados</option>
            {ORDER_STATUSES.map((status) => (
              <option key={status} value={status}>{status}</option>
            ))}
          </select>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" className="gap-2" onClick={() => setShowSeparationReport(true)}>
            <ClipboardList className="w-4 h-4" /> Reporte de separación
          </Button>
          <Link to="/registro-pedido" target="_blank" rel="noopener noreferrer">
            <Button className="gap-2">
              <Plus className="w-4 h-4" /> Registrar pedido
            </Button>
          </Link>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 mb-4 p-3 rounded-lg border border-border bg-muted/20">
        <span className="text-xs uppercase tracking-widest text-muted-foreground">Emitir boletas por periodo</span>
        <select
          value={periodMode}
          onChange={(e) => {
            setPeriodMode(e.target.value as "dia" | "mes");
            setPeriodValue("");
          }}
          className="flex h-9 rounded-md border border-input bg-background px-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        >
          <option value="dia">Por día</option>
          <option value="mes">Por mes</option>
        </select>
        <Input
          type={periodMode === "dia" ? "date" : "month"}
          value={periodValue}
          onChange={(e) => setPeriodValue(e.target.value)}
          className="w-auto"
        />
        <Button variant="outline" size="sm" onClick={handlePeriodSearch} disabled={!periodValue} className="gap-2">
          <CalendarSearch className="w-3.5 h-3.5" /> Buscar pedidos del periodo
        </Button>
        <span className="text-xs text-muted-foreground">
          Junta pedidos sin saldo restante y "Entregado a delivery", según la fecha de su último pago.
        </span>
      </div>

      {selectedOrderIds.size > 0 && (
        <div className="flex flex-wrap items-start justify-between gap-3 mb-4 p-3 rounded-lg border border-primary/30 bg-primary/5">
          <div className="flex-1 min-w-[240px]">
            <p className="text-sm font-medium mb-1">{selectedOrderIds.size} pedido(s) seleccionado(s)</p>
            <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
              {selectedOrders.map((o) => (
                <span key={o.id} className="text-xs px-2 py-0.5 rounded-md bg-background border border-border">
                  P{o.id} {o.customerName} · S/.{o.total.toFixed(2)}
                </span>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setSelectedOrderIds(new Set())}
              disabled={bulkEmitting}
              className="text-xs text-muted-foreground hover:text-foreground underline underline-offset-2"
            >
              Cancelar selección
            </button>
            <Button onClick={handleBulkEmit} disabled={bulkEmitting} className="gap-2">
              <FileText className="w-3.5 h-3.5" />
              {bulkEmitting && bulkProgress ? `Emitiendo ${bulkProgress.done} de ${bulkProgress.total}...` : `Emitir boletas seleccionadas (${selectedOrderIds.size})`}
            </Button>
          </div>
        </div>
      )}

      <div className="border border-border rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="border-b border-border bg-muted/30">
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">
                  <input
                    type="checkbox"
                    checked={allPageSelected}
                    onChange={toggleSelectAllPage}
                    disabled={pageSelectableIds.length === 0}
                    aria-label="Seleccionar todos los pedidos elegibles de esta página"
                  />
                </th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Pedido</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Cliente</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Celular</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Ubicación</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Tipo de delivery</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Vendedor</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Estado</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Total</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Pagado</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Restante</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Fecha</th>
                <th className="text-right text-xs uppercase tracking-widest text-muted-foreground py-3 px-4"></th>
              </tr>
            </thead>
            <tbody>
              {pageOrders.map((order) => {
                const isExpanded = expandedId === order.id;
                const paid = order.payments.reduce((sum, p) => sum + p.amount, 0);
                const remaining = Math.max(order.total - paid, 0);
                return (
                  <Fragment key={order.id}>
                    <tr
                      onClick={() => setExpandedId(isExpanded ? null : order.id)}
                      className="border-b border-border last:border-0 hover:bg-muted/10 transition-colors cursor-pointer"
                    >
                      <td className="py-3 px-4" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={selectedOrderIds.has(order.id)}
                          onChange={() => toggleOrderSelected(order.id)}
                          disabled={!canEmitBoleta(order)}
                          title={
                            !canEmitBoleta(order)
                              ? order.status === "Registrado"
                                ? "Registra un pago primero"
                                : "Este pedido ya tiene una boleta emitida"
                              : "Seleccionar para emitir boleta"
                          }
                        />
                      </td>
                      <td className="py-3 px-4 text-sm font-medium text-primary">
                        <span className="inline-flex items-center gap-1.5">
                          P{order.id}
                          {isNearSeparationDeadline(order, separationDays, nearSeparationDeadlineDays) && (
                            <span title="Cerca del plazo de separación (o ya vencido)">
                              <Flag className="w-3.5 h-3.5 text-destructive fill-destructive shrink-0" aria-label="Cerca del plazo de separación" />
                            </span>
                          )}
                        </span>
                        {order.type === "Regularización" && (
                          <div className="text-[10px] uppercase tracking-wide text-amber-600 font-semibold">Regularización</div>
                        )}
                      </td>
                      <td className="py-3 px-4 font-medium">
                        {order.customerName}
                        <div className="text-xs text-muted-foreground font-normal">Código: #{order.customerId}</div>
                      </td>
                      <td className="py-3 px-4 text-muted-foreground text-sm">{order.customerMobile}</td>
                      <td className="py-3 px-4 text-muted-foreground text-sm">
                        {order.customerDistrict}, {order.customerProvince}, {order.customerDepartment}
                      </td>
                      <td className="py-3 px-4 text-muted-foreground text-sm">{deliveryLabelMap[order.customerDeliveryType] ?? order.customerDeliveryType}</td>
                      <td className="py-3 px-4 text-muted-foreground text-sm">{order.sellerName || "—"}</td>
                      <td className="py-3 px-4">
                        <span className={`inline-block px-2 py-0.5 rounded-md text-xs font-semibold ${STATUS_BADGE_CLASS[order.status]}`}>
                          {order.status}
                        </span>
                      </td>
                      <td className="py-3 px-4 font-medium">S/.{order.total.toFixed(2)}</td>
                      <td className="py-3 px-4 text-emerald-600 text-sm">S/.{paid.toFixed(2)}</td>
                      <td className="py-3 px-4 text-sm">
                        {remaining > 0 ? <span className="text-amber-600">S/.{remaining.toFixed(2)}</span> : "—"}
                      </td>
                      <td className="py-3 px-4 text-muted-foreground text-sm">{formatDate(order.createdAt)}</td>
                      <td className="py-3 px-4 text-right">
                        {isExpanded ? (
                          <ChevronUp className="w-4 h-4 inline text-muted-foreground" />
                        ) : (
                          <ChevronDown className="w-4 h-4 inline text-muted-foreground" />
                        )}
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr key={`${order.id}-detail`} className="border-b border-border last:border-0 bg-muted/20">
                        <td colSpan={13} className="px-4 py-3 space-y-4">
                          <p className="text-sm">
                            <span className="text-muted-foreground">Documento:</span> <span className="font-medium">{order.customerDocument}</span>
                            {" · "}
                            <span className="text-muted-foreground">Celular:</span> <span className="font-medium">{order.customerMobile}</span>
                            {order.customerAddress && (
                              <>
                                {" · "}
                                <span className="text-muted-foreground">Dirección:</span> <span className="font-medium">{order.customerAddress}</span>
                              </>
                            )}
                            {order.warehouseLocation && (
                              <>
                                {" · "}
                                <span className="text-muted-foreground">Ubicación:</span> <span className="font-medium">{order.warehouseLocation}</span>
                              </>
                            )}
                          </p>
                          <h4 className="text-xs uppercase tracking-widest text-muted-foreground mb-2">
                            Productos ({order.items.length})
                          </h4>
                          <table className="w-full text-sm">
                            <thead>
                              <tr className="text-xs uppercase tracking-widest text-muted-foreground">
                                <th className="text-left py-1.5 font-medium">Código</th>
                                <th className="text-left py-1.5 font-medium">Producto</th>
                                <th className="text-left py-1.5 font-medium">Color</th>
                                <th className="text-right py-1.5 font-medium">Precio</th>
                                <th className="text-right py-1.5 font-medium">Cant.</th>
                                <th className="text-right py-1.5 font-medium">Dcto.</th>
                                <th className="text-right py-1.5 font-medium">Subtotal</th>
                                <th className="text-right py-1.5 font-medium">Reseña</th>
                              </tr>
                            </thead>
                            <tbody>
                              {order.items.map((item) => (
                                <tr key={item.id}>
                                  <td className="py-1.5 text-muted-foreground">{item.productCode || "—"}</td>
                                  <td className="py-1.5">
                                    {item.productName}
                                    {item.serviceId !== null && (
                                      <span className="ml-1.5 text-[10px] uppercase tracking-wide text-primary font-semibold">Servicio</span>
                                    )}
                                  </td>
                                  <td className="py-1.5 text-muted-foreground">
                                    {item.serviceId === null ? <ItemColorEditor orderId={order.id} item={item} /> : "—"}
                                  </td>
                                  <td className="py-1.5 text-right">S/.{item.unitPrice.toFixed(2)}</td>
                                  <td className="py-1.5 text-right">
                                    {item.serviceId !== null ? (
                                      <ServiceItemEditor orderId={order.id} item={item} />
                                    ) : (
                                      <ProductQuantityEditor orderId={order.id} item={item} />
                                    )}
                                  </td>
                                  <td className="py-1.5 text-right text-muted-foreground">
                                    {item.serviceId === null ? (
                                      <ProductDiscountEditor orderId={order.id} item={item} />
                                    ) : item.discount > 0 ? (
                                      `S/.${item.discount.toFixed(2)}`
                                    ) : (
                                      "—"
                                    )}
                                  </td>
                                  <td className="py-1.5 text-right font-medium">S/.{item.subtotal.toFixed(2)}</td>
                                  <td className="py-1.5 text-right">
                                    {item.productId !== null && order.status === "Entregado a delivery" && (
                                      <a
                                        href={buildProductReviewWhatsAppLink(order, item)}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        title="Pedir reseña de este producto por WhatsApp"
                                        className="inline-flex items-center justify-center p-1.5 rounded-md text-muted-foreground hover:text-primary hover:bg-muted"
                                      >
                                        <MessageCircle className="w-4 h-4" />
                                      </a>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>

                          {(order.status === "Separación" || order.status === "Separado en almacén") && order.separationDeadline && (
                            <p className="text-sm text-amber-600">
                              Pago parcial (S/.{paid.toFixed(2)} de S/.{order.total.toFixed(2)}). Plazo para cancelar: {" "}
                              <span className="font-medium">{formatDateOnly(order.separationDeadline)}</span>.
                            </p>
                          )}

                          {order.payments.length > 0 && (
                            <div>
                              <h4 className="text-xs uppercase tracking-widest text-muted-foreground mb-2">Pagos registrados</h4>
                              <table className="w-full text-sm">
                                <thead>
                                  <tr className="text-xs uppercase tracking-widest text-muted-foreground">
                                    <th className="text-left py-1.5 font-medium">Fecha</th>
                                    <th className="text-left py-1.5 font-medium">Medio</th>
                                    <th className="text-left py-1.5 font-medium">Registrado por</th>
                                    <th className="text-left py-1.5 font-medium">Captura</th>
                                    <th className="text-right py-1.5 font-medium">Monto</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {order.payments.map((payment) => (
                                    <tr key={payment.id}>
                                      <td className="py-1.5 text-muted-foreground">{formatDateOnly(payment.createdAt)}</td>
                                      <td className="py-1.5">{payment.source}</td>
                                      <td className="py-1.5 text-muted-foreground">{payment.registeredBy}</td>
                                      <td className="py-1.5">
                                        {payment.proofImage && (
                                          <a
                                            href={productImageUrl(payment.proofImage)}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="text-primary hover:underline"
                                          >
                                            Ver
                                          </a>
                                        )}
                                      </td>
                                      <td className="py-1.5 text-right font-medium">S/.{payment.amount.toFixed(2)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}

                          <div>
                            <h4 className="text-xs uppercase tracking-widest text-muted-foreground mb-2">Registrar pago</h4>
                            <PaymentForm orderId={order.id} />
                          </div>

                          {CHARGE_TYPE_DELIVERY_TYPES.includes(order.customerDeliveryType) && <ChargeTypeSelector order={order} />}

                          <AddOrderItemsExtras order={order} />

                          {settings?.requireDeliveryReceipt !== false && COURIER_DELIVERY_TYPES.includes(order.customerDeliveryType) && (
                            <ReceiptForm order={order} />
                          )}

                          {(order.status === "Separación" ||
                            order.status === "Separado en almacén" ||
                            order.status === "Pendiente de envío en almacén por acumulación") && <WarehouseLocationForm order={order} />}

                          <div className="flex flex-wrap items-center gap-3">
                            <SendStatusWhatsAppButton orderId={order.id} />
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => printOrder(order, cornerLogosMap, deliveryLabelMap)}
                              disabled={order.status === "Registrado"}
                              title={order.status === "Registrado" ? "Registra un pago primero" : "Imprimir reporte A5"}
                              className="gap-2"
                            >
                              <Printer className="w-3.5 h-3.5" /> Imprimir
                            </Button>
                            {(() => {
                              const boleta = order.boleta;
                              if (boleta?.status === "aceptado" || boleta?.status === "aceptado_con_observaciones") {
                                return (
                                  <span
                                    className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-md ${
                                      boleta.status === "aceptado" ? "bg-emerald-500/10 text-emerald-600" : "bg-amber-500/10 text-amber-600"
                                    }`}
                                  >
                                    <a
                                      href={`/api/orders/${order.id}/boleta/pdf`}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center gap-1.5 hover:opacity-80"
                                      title={
                                        boleta.status === "aceptado_con_observaciones"
                                          ? `${boleta.sunatResponseDescription} — clic para ver el PDF`
                                          : "Clic para ver/descargar el PDF"
                                      }
                                    >
                                      <FileText className="w-3.5 h-3.5" /> Boleta {boleta.serie}-{boleta.correlativo}
                                    </a>
                                    {boleta.driveFileId && (
                                      <a
                                        href={`https://drive.google.com/file/d/${boleta.driveFileId}/view`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        title="Ver copia en Google Drive"
                                        className="hover:opacity-80"
                                      >
                                        <ExternalLink className="w-3.5 h-3.5" />
                                      </a>
                                    )}
                                  </span>
                                );
                              }
                              if (boleta?.status === "pendiente") {
                                return (
                                  <span className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1.5 text-muted-foreground">
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" /> Boleta en proceso...
                                  </span>
                                );
                              }
                              const isRetry = boleta?.status === "error_envio";
                              return (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => boletaMutation.mutate(order.id)}
                                  disabled={boletaMutation.isPending || order.status === "Registrado"}
                                  title={
                                    order.status === "Registrado"
                                      ? "Registra un pago primero"
                                      : isRetry
                                        ? boleta.errorMessage
                                        : undefined
                                  }
                                  className="gap-2"
                                >
                                  <FileText className="w-3.5 h-3.5" />
                                  {boletaMutation.isPending ? "Emitiendo..." : isRetry ? "Reintentar envío a SUNAT" : "Emitir boleta"}
                                </Button>
                              );
                            })()}
                            {order.status === "Separación" && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => warehouseMutation.mutate(order.id)}
                                disabled={warehouseMutation.isPending || !order.warehouseLocation}
                                title={!order.warehouseLocation ? "Guarda una ubicación de almacén primero" : undefined}
                                className="gap-2 text-sky-600 hover:text-sky-600"
                              >
                                <Warehouse className="w-3.5 h-3.5" /> Marcar como separado en almacén
                              </Button>
                            )}
                            {isNearSeparationDeadline(order, separationDays, nearSeparationDeadlineDays) && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => handleLiberar(order)}
                                disabled={liberateMutation.isPending}
                                title="Plazo de separación vencido con saldo pendiente — libera el pedido y devuelve el stock"
                                className="gap-2 text-destructive hover:text-destructive"
                              >
                                <Unlock className="w-3.5 h-3.5" /> Liberar pedido
                              </Button>
                            )}
                            {order.status === "Pendiente de envío" && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => readyForDeliveryMutation.mutate(order.id)}
                                disabled={readyForDeliveryMutation.isPending}
                                className="gap-2 text-purple-600 hover:text-purple-600"
                              >
                                <PackageCheck className="w-3.5 h-3.5" /> Marcar como listo para delivery
                              </Button>
                            )}
                            {order.status === "Listo para delivery" && (() => {
                              const needsReceipt =
                                settings?.requireDeliveryReceipt !== false &&
                                COURIER_DELIVERY_TYPES.includes(order.customerDeliveryType) &&
                                !order.receiptImage;
                              return (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => deliverMutation.mutate(order.id)}
                                  disabled={deliverMutation.isPending || needsReceipt}
                                  title={needsReceipt ? "Sube el recibo del envío primero" : undefined}
                                  className="gap-2 text-emerald-600 hover:text-emerald-600"
                                >
                                  <Truck className="w-3.5 h-3.5" /> Marcar como entregado a delivery
                                </Button>
                              );
                            })()}
                            {order.status === "Pendiente de envío" && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => accumulateMutation.mutate(order.id)}
                                disabled={accumulateMutation.isPending}
                                title="Guarda el pedido en almacén para despacharlo junto con otros pedidos del mismo cliente más adelante"
                                className="gap-2 text-violet-600 hover:text-violet-600"
                              >
                                <Archive className="w-3.5 h-3.5" /> Guardar en almacén (acumulación)
                              </Button>
                            )}
                            {order.status === "Pendiente de envío en almacén por acumulación" && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => releaseAccumulateMutation.mutate(order.id)}
                                disabled={releaseAccumulateMutation.isPending}
                                title="Libera el pedido de vuelta a Pendiente de envío para despacharlo"
                                className="gap-2 text-violet-600 hover:text-violet-600"
                              >
                                <ArchiveRestore className="w-3.5 h-3.5" /> Liberar de almacén
                              </Button>
                            )}
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleDelete(order)}
                              disabled={deleteMutation.isPending}
                              className="gap-2 text-destructive hover:text-destructive"
                            >
                              <Trash2 className="w-3.5 h-3.5" /> Eliminar pedido
                            </Button>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
              {isLoading && (
                <tr>
                  <td colSpan={13} className="py-12 text-center text-muted-foreground">Cargando pedidos...</td>
                </tr>
              )}
              {isError && (
                <tr>
                  <td colSpan={13} className="py-12 text-center text-destructive">No se pudo conectar con la API.</td>
                </tr>
              )}
              {!isLoading && !isError && filteredOrders.length === 0 && (
                <tr>
                  <td colSpan={13} className="py-12 text-center text-muted-foreground">
                    {orders.length === 0 ? "No hay pedidos registrados." : "Ningún pedido coincide con la búsqueda."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />

      {showSeparationReport && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-foreground/60"
          onClick={() => setShowSeparationReport(false)}
        >
          <div
            className="bg-background rounded-lg border border-border shadow-xl w-full max-w-6xl max-h-[85vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between p-4 border-b border-border">
              <h2 className="text-lg font-semibold">
                Pedidos en separación ({separationReportOrders.length}) — del más antiguo al más reciente
              </h2>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-2"
                  onClick={() => printSeparationReport(separationReportOrders)}
                >
                  <Printer className="w-4 h-4" /> Imprimir
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setShowSeparationReport(false)}>
                  <X className="w-4 h-4" />
                </Button>
              </div>
            </div>
            <div className="overflow-auto p-4">
              <table className="w-full text-sm whitespace-nowrap">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground border-b border-border">
                    <th className="py-2 pr-4">Pedido</th>
                    <th className="py-2 pr-4">Fecha de compra</th>
                    <th className="py-2 pr-4">Último pago</th>
                    <th className="py-2 pr-4">Cliente</th>
                    <th className="py-2 pr-4 text-right">Días separado</th>
                    <th className="py-2 pr-4 text-right">Total</th>
                    <th className="py-2 pr-4 text-right">Pagado</th>
                    <th className="py-2 pr-4 text-right">Restante</th>
                  </tr>
                </thead>
                <tbody>
                  {separationReportOrders.map((order) => {
                    const paid = order.payments.reduce((sum, p) => sum + p.amount, 0);
                    const lastPay = lastPaymentDate(order);
                    return (
                      <tr key={order.id} className="border-b border-border/50">
                        <td className="py-2 pr-4 font-medium text-primary">P{order.id}</td>
                        <td className="py-2 pr-4">{formatFullDateTime(order.createdAt)}</td>
                        <td className="py-2 pr-4">{lastPay ? formatFullDateTime(lastPay.toISOString()) : "—"}</td>
                        <td className="py-2 pr-4">{order.customerName}</td>
                        <td className="py-2 pr-4 text-right">{daysSince(order.createdAt)}</td>
                        <td className="py-2 pr-4 text-right">S/.{order.total.toFixed(2)}</td>
                        <td className="py-2 pr-4 text-right">S/.{paid.toFixed(2)}</td>
                        <td className="py-2 pr-4 text-right">S/.{(order.total - paid).toFixed(2)}</td>
                      </tr>
                    );
                  })}
                  {separationReportOrders.length === 0 && (
                    <tr>
                      <td colSpan={8} className="py-8 text-center text-muted-foreground">
                        No hay pedidos en separación.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default AdminOrders;
