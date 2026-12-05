import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Star, CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import Header from "@/components/Header";
import { fetchProductReviewLinkData, submitProductReview } from "@/lib/api";
import { productImageUrl } from "@/lib/images";

const StarInput = ({ value, onChange }: { value: number; onChange: (n: number) => void }) => (
  <div className="flex gap-1">
    {[1, 2, 3, 4, 5].map((n) => (
      <button key={n} type="button" onClick={() => onChange(n)} aria-label={`${n} estrellas`}>
        <Star className={`w-8 h-8 transition-colors ${n <= value ? "fill-primary text-primary" : "text-muted-foreground hover:text-primary"}`} />
      </button>
    ))}
  </div>
);

// Página del link que se le manda al cliente por WhatsApp una vez que ya
// recibió su pedido (ver comentario de POST /api/product-reviews en
// server/index.js) — el customerId/productId del link son lo que
// identifica al cliente acá, sin necesidad de sesión ni contraseña.
const ProductReviewLink = () => {
  const { customerId, productId } = useParams<{ customerId: string; productId: string }>();
  const customerIdNum = Number(customerId);
  const productIdNum = Number(productId);
  const validParams = Number.isInteger(customerIdNum) && Number.isInteger(productIdNum);

  const { data, isLoading, isError } = useQuery({
    queryKey: ["productReviewLink", customerIdNum, productIdNum],
    queryFn: () => fetchProductReviewLinkData(customerIdNum, productIdNum),
    enabled: validParams,
  });

  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState("");
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    if (data?.existingReview) {
      setRating(data.existingReview.rating);
      setComment(data.existingReview.comment);
    }
  }, [data]);

  const mutation = useMutation({
    mutationFn: () => submitProductReview({ customerId: customerIdNum, productId: productIdNum, rating, comment: comment.trim() }),
    onSuccess: () => setSubmitted(true),
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "No se pudo enviar tu valoración"),
  });

  const handleSubmit = () => {
    if (rating < 1) {
      toast.error("Elige una calificación de 1 a 5 estrellas");
      return;
    }
    if (!comment.trim()) {
      toast.error("Escribe tu comentario");
      return;
    }
    mutation.mutate();
  };

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <div className="container mx-auto px-4 md:px-8 py-16 md:py-24 max-w-md">
        {!validParams || isError || data?.eligible === false ? (
          <div className="text-center space-y-2">
            <h1 className="text-xl font-medium" style={{ fontFamily: "var(--font-display)" }}>
              Link inválido
            </h1>
            <p className="text-muted-foreground">
              {data && data.eligible === false
                ? "Este link no corresponde a un producto que ya te hayamos entregado."
                : "Este link de valoración no es válido o ya venció."}
            </p>
          </div>
        ) : isLoading ? (
          <p className="text-center text-muted-foreground">Cargando...</p>
        ) : submitted ? (
          <div className="text-center space-y-3">
            <CheckCircle2 className="w-12 h-12 text-primary mx-auto" />
            <h1 className="text-xl font-medium" style={{ fontFamily: "var(--font-display)" }}>
              ¡Gracias por tu valoración!
            </h1>
            <p className="text-muted-foreground">Tu opinión ya aparece en la página del producto.</p>
          </div>
        ) : (
          data && (
            <div className="border border-border rounded-lg p-6 space-y-4">
              <div className="flex items-center gap-3">
                {data.productImage && (
                  <img
                    src={productImageUrl(data.productImage)}
                    alt={data.productName}
                    className="w-16 h-16 rounded-md object-cover shrink-0"
                  />
                )}
                <div>
                  <p className="text-sm text-muted-foreground">Hola {data.customerFirstName}, cuéntanos qué te pareció</p>
                  <h1 className="font-medium" style={{ fontFamily: "var(--font-display)" }}>{data.productName}</h1>
                </div>
              </div>
              <StarInput value={rating} onChange={setRating} />
              <textarea
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder="Cuéntanos qué te pareció..."
                rows={4}
                className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 resize-y"
              />
              <Button onClick={handleSubmit} disabled={mutation.isPending} className="w-full py-6 text-sm tracking-widest uppercase gap-2">
                {mutation.isPending ? "Enviando..." : data.existingReview ? "Actualizar valoración" : "Enviar valoración"}
              </Button>
            </div>
          )
        )}
      </div>
    </div>
  );
};

export default ProductReviewLink;
