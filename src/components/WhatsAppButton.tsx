const WhatsAppButton = () => {
  const phoneNumber = "51914104629";
  const message = "Hola, me interesa comprar unas carteras 👜";
  const url = `https://wa.me/${phoneNumber}?text=${encodeURIComponent(message)}`;

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="fixed bottom-6 right-6 z-50 shadow-lg rounded-md transition-transform hover:scale-110"
      aria-label="Contactar por WhatsApp"
    >
      <img src="/whatsapp-chat.png" alt="Chatea con nosotros por WhatsApp" width={563} height={233} className="h-14 w-auto" />
    </a>
  );
};

export default WhatsAppButton;
