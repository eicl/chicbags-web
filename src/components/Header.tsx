import { useState } from "react";
import { ShoppingBag, Menu, X, Search, User, Truck, Lock, Star } from "lucide-react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useCart } from "@/context/CartContext";
import { useCustomerAuth } from "@/context/CustomerAuthContext";
import { motion, AnimatePresence } from "framer-motion";
import { fetchDeliveryTypes, fetchPaymentCardLogos, fetchSettings } from "@/lib/api";
import { productImageUrl } from "@/lib/images";

const NAV_LINKS = [
  { href: "/", label: "Inicio" },
  { href: "/catalogo", label: "Catálogo" },
  { href: "/#nosotros", label: "Nosotros" },
  { href: "/#contacto", label: "Contacto" },
];

const TOPBAR_ITEMS = [
  { icon: Truck, label: "Envíos a todo Perú" },
  { icon: Lock, label: "Pago seguro: Yape, Plin, Tarjetas y más" },
  { icon: Star, label: "Calidad garantizada" },
];

const isRouteLink = (href: string) => href === "/" || href === "/catalogo";

const Header = () => {
  const { totalItems, setIsCartOpen } = useCart();
  const { customer } = useCustomerAuth();
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const { data: deliveryTypes = [] } = useQuery({ queryKey: ["deliveryTypes"], queryFn: fetchDeliveryTypes });
  const { data: cardLogos = [] } = useQuery({ queryKey: ["paymentCardLogos"], queryFn: fetchPaymentCardLogos });
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: fetchSettings });
  // De los 3 "Motorizado" (mismo dibujo, solo cambia el color por tipo), en
  // la franja pública solo se muestra el azul (Motorizado Cliente) como
  // representante genérico — los otros dos quedan solo para la etiqueta
  // impresa y el registro de cliente.
  const visibleDeliveryLogos = deliveryTypes.filter(
    (d) => d.visible && d.image && d.deliveryType !== "Motorizado Delivery" && d.deliveryType !== "Motorizado Express"
  );

  return (
    <header className="sticky top-0 z-50 bg-background/95 backdrop-blur-md border-b border-border">
      <div className="flex flex-col items-center gap-1.5 bg-muted py-2 px-4 text-[11px] md:text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 md:gap-0 md:divide-x divide-border">
          {TOPBAR_ITEMS.map(({ icon: Icon, label }) => (
            <span key={label} className="flex items-center gap-1.5 md:gap-2 md:px-6">
              <Icon className="w-3 h-3 md:w-3.5 md:h-3.5 text-primary shrink-0" />
              {label}
            </span>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2.5">
          {visibleDeliveryLogos.map((d) => (
            <img
              key={d.deliveryType}
              src={productImageUrl(d.image)}
              alt={d.displayName || d.deliveryType}
              title={d.displayName || d.deliveryType}
              className="h-5 w-auto object-contain rounded-sm"
            />
          ))}
          {visibleDeliveryLogos.length > 0 && <span className="w-px h-4 bg-border" />}
          <img src="/yape-logo.png" alt="Yape" title="Yape" className="h-5 w-auto object-contain rounded-sm" />
          {cardLogos.map((logo) => (
            <img key={logo.id} src={productImageUrl(logo.image)} alt="" className="h-4 w-auto object-contain" />
          ))}
          {settings?.paymentGatewayLogo && (
            <img src={productImageUrl(settings.paymentGatewayLogo)} alt="Izipay" title="Izipay" className="h-4 w-auto object-contain" />
          )}
        </div>
      </div>

      <div className="container mx-auto flex items-center justify-between py-4 px-4 md:px-8">
        <Link to="/">
          <h1 className="flex items-center gap-2 text-2xl md:text-3xl font-semibold tracking-tight" style={{ fontFamily: "var(--font-display)" }}>
            <img src="/chicBags.jpeg" alt="ChicBags" className="w-12 h-12 md:w-14 md:h-14 rounded-full object-cover" />
            ChicBags
          </h1>
        </Link>
        <nav className="hidden md:flex gap-8 text-sm tracking-widest uppercase text-muted-foreground">
          {NAV_LINKS.map((link) =>
            isRouteLink(link.href) ? (
              <Link key={link.href} to={link.href} className="hover:text-primary transition-colors">
                {link.label}
              </Link>
            ) : (
              <a key={link.href} href={link.href} className="hover:text-primary transition-colors">
                {link.label}
              </a>
            )
          )}
        </nav>
        <div className="flex items-center gap-1">
          <button
            className="hidden sm:inline-flex p-2 hover:bg-muted rounded-full transition-colors"
            aria-label="Buscar"
          >
            <Search className="w-5 h-5 text-foreground" />
          </button>
          <Link
            to="/mi-cuenta"
            className="hidden sm:inline-flex items-center gap-2 p-2 hover:bg-muted rounded-full transition-colors"
            aria-label="Mi cuenta"
          >
            <User className="w-5 h-5 text-foreground" />
            {customer && <span className="text-sm text-foreground pr-1">Hola, {customer.firstName}</span>}
          </Link>
          <button
            onClick={() => setIsCartOpen(true)}
            className="relative p-2 hover:bg-muted rounded-full transition-colors"
            aria-label="Abrir carrito"
          >
            <ShoppingBag className="w-5 h-5 text-foreground" />
            <AnimatePresence>
              {totalItems > 0 && (
                <motion.span
                  initial={{ scale: 0 }}
                  animate={{ scale: 1 }}
                  exit={{ scale: 0 }}
                  className="absolute -top-1 -right-1 bg-primary text-primary-foreground text-xs w-5 h-5 rounded-full flex items-center justify-center font-medium"
                >
                  {totalItems}
                </motion.span>
              )}
            </AnimatePresence>
          </button>
          <button
            onClick={() => setIsMenuOpen((open) => !open)}
            className="md:hidden p-2 hover:bg-muted rounded-full transition-colors"
            aria-label={isMenuOpen ? "Cerrar menú" : "Abrir menú"}
            aria-expanded={isMenuOpen}
          >
            {isMenuOpen ? <X className="w-5 h-5 text-foreground" /> : <Menu className="w-5 h-5 text-foreground" />}
          </button>
        </div>
      </div>

      <AnimatePresence>
        {isMenuOpen && (
          <motion.nav
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="md:hidden overflow-hidden border-t border-border"
          >
            <div className="flex flex-col px-4 py-2">
              {NAV_LINKS.map((link) =>
                isRouteLink(link.href) ? (
                  <Link
                    key={link.href}
                    to={link.href}
                    onClick={() => setIsMenuOpen(false)}
                    className="py-3 text-sm tracking-widest uppercase text-muted-foreground hover:text-primary transition-colors border-b border-border last:border-0"
                  >
                    {link.label}
                  </Link>
                ) : (
                  <a
                    key={link.href}
                    href={link.href}
                    onClick={() => setIsMenuOpen(false)}
                    className="py-3 text-sm tracking-widest uppercase text-muted-foreground hover:text-primary transition-colors border-b border-border last:border-0"
                  >
                    {link.label}
                  </a>
                )
              )}
            </div>
          </motion.nav>
        )}
      </AnimatePresence>
    </header>
  );
};

export default Header;
