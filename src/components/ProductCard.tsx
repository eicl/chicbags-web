import { useState } from "react";
import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import { Share2, ShoppingCart } from "lucide-react";
import { Product, ProductColor, useCart } from "@/context/CartContext";
import { productImageUrl } from "@/lib/images";
import { CART_ENABLED } from "@/lib/config";
import { sortColors } from "@/lib/colors";
import { shareProductLink } from "@/lib/share";

// Si el primer color (el que se mostraría por defecto) está agotado, elige
// al azar la foto de otro color que sí tenga stock, para no mostrar en el
// catálogo principal un color que no se puede comprar. Si todos están
// agotados, no hay de otra: se queda en el primero.
const pickDefaultColorIndex = (colors: ProductColor[]) => {
  if (colors.length === 0 || colors[0].stock > 0) return 0;
  const inStock = colors.map((_, index) => index).filter((index) => colors[index].stock > 0);
  if (inStock.length === 0) return 0;
  return inStock[Math.floor(Math.random() * inStock.length)];
};

interface ProductCardProps {
  product: Product;
  isNew?: boolean;
  // Usados por la vitrina pública sin precios ni compra (ver ShowcaseCatalog):
  // oculta el precio, el botón de agregar al carrito, y cambia a dónde
  // apunta la tarjeta al hacer click.
  hidePrice?: boolean;
  showAddToCart?: boolean;
  linkPrefix?: string;
}

const ProductCard = ({
  product,
  isNew = false,
  hidePrice = false,
  showAddToCart = true,
  linkPrefix = "/producto",
}: ProductCardProps) => {
  const { addToCart } = useCart();
  const colors = sortColors(product.colors ?? []);
  const [selectedColor, setSelectedColor] = useState(() => pickDefaultColorIndex(colors));
  const [hoveredColor, setHoveredColor] = useState<number | null>(null);

  const activeColor = hoveredColor ?? selectedColor;
  const displayImage = colors[activeColor]?.image ?? product.image;
  const activeStock = colors[activeColor]?.stock;

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: "-50px" }}
      transition={{ duration: 0.5 }}
      className="group bg-card rounded-lg border border-border shadow-sm overflow-hidden"
    >
      <Link to={`${linkPrefix}/${product.id}`}>
        <div className="relative aspect-[4/5] overflow-hidden bg-muted">
          <div className="absolute top-3 left-3 z-10 flex flex-col items-start gap-2">
            {isNew && (
              <span className="bg-primary text-primary-foreground text-[10px] font-medium tracking-widest uppercase px-2.5 py-1 rounded-sm">
                Nuevo
              </span>
            )}
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                shareProductLink(product.name, `${window.location.origin}/producto/${product.id}`);
              }}
              className="p-3 rounded-full bg-background/80 text-foreground hover:bg-background transition-colors shadow-sm"
              aria-label={`Compartir ${product.name}`}
              title="Compartir este producto"
            >
              <Share2 className="w-6 h-6" />
            </button>
          </div>
          {colors.length > 0 && (
            <span
              className={`absolute top-3 right-3 z-10 text-[10px] font-medium tracking-widest uppercase px-2.5 py-1 rounded-sm ${
                activeStock === 0 ? "bg-destructive text-destructive-foreground" : "bg-emerald-600 text-white"
              }`}
            >
              {activeStock === 0 ? "Agotado" : "Disponible"}
            </span>
          )}
          <img
            src={productImageUrl(displayImage)}
            alt={`${product.name}${colors[activeColor] ? " - " + colors[activeColor].name : ""}`}
            loading="lazy"
            width={640}
            height={800}
            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-700"
          />
          {colors[activeColor] && (
            <span className="absolute bottom-3 left-3 z-10 bg-background/85 backdrop-blur-sm text-foreground text-[15px] font-medium tracking-widest uppercase px-3.5 py-1.5 rounded-sm">
              {colors[activeColor].name}
            </span>
          )}
        </div>
        {showAddToCart && colors[selectedColor]?.stock !== 0 && (
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!CART_ENABLED) return;
              const color = colors[selectedColor];
              addToCart({ ...product, image: color?.image ?? product.image }, color?.name, color?.stock);
            }}
            disabled={!CART_ENABLED}
            className={`w-full flex items-center justify-center gap-2 py-3 text-xs font-medium tracking-widest uppercase bg-foreground text-background transition-colors ${
              CART_ENABLED ? "hover:bg-primary" : "cursor-not-allowed opacity-60"
            }`}
            aria-label={CART_ENABLED ? `Agregar ${product.name} al carrito` : "Compra no disponible por el momento"}
            title={CART_ENABLED ? undefined : "Compra no disponible por el momento"}
          >
            <ShoppingCart className="w-4 h-4" /> Agregar al carrito
          </button>
        )}
        {colors.length > 1 && (
          <div className="flex items-center justify-center gap-3 py-3 border-b border-border">
            {colors.map((color, index) => (
              <button
                key={color.name}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setSelectedColor(index);
                }}
                onMouseEnter={() => setHoveredColor(index)}
                onMouseLeave={() => setHoveredColor(null)}
                aria-label={`Ver color ${color.name}${color.stock === 0 ? " (agotado)" : ""}`}
                aria-pressed={selectedColor === index}
                title={color.stock === 0 ? `${color.name} - Agotado` : color.name}
                className={`w-[30px] h-[30px] rounded-full border-2 transition-all ${
                  selectedColor === index ? "border-primary scale-110" : "border-border hover:scale-105"
                } ${color.stock === 0 ? "opacity-40" : ""}`}
                style={{ backgroundColor: color.hex }}
              />
            ))}
          </div>
        )}
        <div className="p-4">
          <div className="flex items-center justify-between mb-1">
            <p className="text-xs tracking-widest uppercase text-muted-foreground">{product.categories.join(", ")}</p>
            {product.code && <p className="text-xs text-muted-foreground">{product.code}</p>}
          </div>
          {product.brand && <p className="text-xs text-primary font-medium mb-0.5">{product.brand}</p>}
          <h3 className="font-medium text-foreground mb-1" style={{ fontFamily: "var(--font-display)" }}>{product.name}</h3>
          <p className="text-sm text-muted-foreground mb-2">{product.description}</p>
          <div className="flex items-center justify-between">
            {hidePrice ? <span /> : <p className="text-foreground font-medium">S/.{product.price.toFixed(2)}</p>}
            {colors[selectedColor] && (
              <p className="text-xs text-muted-foreground">{colors[selectedColor].name}</p>
            )}
          </div>
        </div>
      </Link>
    </motion.div>
  );
};

export default ProductCard;
