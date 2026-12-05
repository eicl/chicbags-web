import { useQuery } from "@tanstack/react-query";
import { Star } from "lucide-react";
import { fetchProductReviews } from "@/lib/api";

const formatDate = (iso: string) => new Date(iso).toLocaleDateString("es-PE", { dateStyle: "medium" });

const StarDisplay = ({ rating }: { rating: number }) => (
  <div className="flex gap-0.5" aria-label={`${rating} de 5 estrellas`}>
    {[1, 2, 3, 4, 5].map((n) => (
      <Star key={n} className={`w-4 h-4 ${n <= rating ? "fill-primary text-primary" : "text-muted-foreground"}`} />
    ))}
  </div>
);

// A diferencia de ReviewsSection.tsx (una valoración por cliente para toda
// la tienda, llenada desde "Mi cuenta"), esta es por producto y se llena
// desde el link público que se le manda al cliente por WhatsApp una vez
// entregado su pedido (ver ProductReviewLink.tsx) — acá solo se muestran,
// no hay formulario.
const ProductReviews = ({ productId }: { productId: number }) => {
  const { data: reviews = [], isLoading } = useQuery({
    queryKey: ["productReviews", productId],
    queryFn: () => fetchProductReviews(productId),
  });

  const average = reviews.length > 0 ? reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length : 0;

  if (!isLoading && reviews.length === 0) return null;

  return (
    <div className="mt-12 lg:mt-16 pt-8 border-t border-border">
      <div className="flex items-center justify-between mb-6 flex-wrap gap-2">
        <h2 className="text-xl font-medium" style={{ fontFamily: "var(--font-display)" }}>
          Valoraciones de este producto
        </h2>
        {reviews.length > 0 && (
          <div className="flex items-center gap-2">
            <StarDisplay rating={Math.round(average)} />
            <span className="text-sm text-muted-foreground">
              {average.toFixed(1)} de 5 ({reviews.length} {reviews.length === 1 ? "valoración" : "valoraciones"})
            </span>
          </div>
        )}
      </div>
      {isLoading ? (
        <p className="text-muted-foreground">Cargando valoraciones...</p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 max-w-3xl">
          {reviews.map((review) => (
            <div key={review.id} className="p-4 border border-border rounded-lg bg-card">
              <StarDisplay rating={review.rating} />
              <p className="text-sm mt-2 mb-3">{review.comment}</p>
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{review.customerName}</span>
                <span>{formatDate(review.createdAt)}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default ProductReviews;
