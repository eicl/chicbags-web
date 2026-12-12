import { Link } from "react-router-dom";
import ProductCatalog from "@/components/ProductCatalog";

// Copia del catálogo pensada para compartir por un link aparte, sin precios
// ni ninguna mención a ChicBags (ni logo ni nombre) — solo para mostrar el
// catálogo, sin carrito ni compra.
const ShowcaseCatalog = () => (
  <div className="min-h-screen bg-background">
    <header className="sticky top-0 z-50 bg-background/95 backdrop-blur-md border-b border-border">
      <div className="container mx-auto flex items-center justify-center py-4 px-4 md:px-8">
        <Link to="/vitrina" className="text-xl md:text-2xl font-semibold tracking-tight" style={{ fontFamily: "var(--font-display)" }}>
          Catálogo
        </Link>
      </div>
    </header>
    <ProductCatalog hidePrice showAddToCart={false} linkPrefix="/vitrina/producto" />
  </div>
);

export default ShowcaseCatalog;
