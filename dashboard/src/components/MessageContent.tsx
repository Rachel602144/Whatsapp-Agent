import { formatRupees, WhatsAppText } from "../format";
import type { StoredMessage } from "../types";

interface ReplyButton {
  type: "reply";
  reply: { id: string; title: string };
}

type OutboundBody =
  | { type: "text"; text: { body: string } }
  | { type: "interactive"; interactive: { type: "button"; body: { text: string }; footer?: { text: string }; action: { buttons: ReplyButton[] } } }
  | {
      type: "interactive";
      interactive: {
        type: "order_details";
        body: { text: string };
        footer?: { text: string };
        action: { parameters: { total_amount: { value: number; offset: number }; order: { items: Array<{ name: string }> } } };
      };
    }
  | { type: "interactive"; interactive: { type: "order_status"; body: { text: string }; action: { parameters: { order: { status: string; description?: string } } } } }
  | { type: "location"; location: { latitude: number; longitude: number; name: string; address: string } }
  | { type: "image"; image: { link: string; caption?: string } }
  | { type: "template"; template: { name: string; components: Array<{ type: string; parameters?: Array<{ type: string; text?: string; payload?: string }> }> } };

export function outboundBodyOf(message: StoredMessage): OutboundBody | null {
  if (message.direction !== "outbound") return null;
  const request = (message.payload as { request?: OutboundBody } | null)?.request;
  return request ?? null;
}

export function paymentIdOf(message: StoredMessage): number | null {
  const paymentId = (message.payload as { paymentId?: unknown } | null)?.paymentId;
  return typeof paymentId === "number" ? paymentId : null;
}

interface MessageContentProps {
  message: StoredMessage;
  /** Simulator only: lets the "guest" tap reply buttons. */
  onButtonTap?: (buttonId: string, buttonTitle: string) => void;
  /** Simulator only: pays an open payment request. */
  onPay?: (paymentId: number) => void;
  payablePaymentIds?: Set<number>;
}

export function MessageContent({ message, onButtonTap, onPay, payablePaymentIds }: MessageContentProps) {
  const body = outboundBodyOf(message);
  const paymentId = paymentIdOf(message);
  const canPay = paymentId !== null && onPay !== undefined && payablePaymentIds?.has(paymentId) === true;

  if (!body) return <WhatsAppText text={message.bodyText} />;

  switch (body.type) {
    case "text":
      return (
        <>
          <WhatsAppText text={body.text.body} />
          {canPay && (
            <button className="pay-button" onClick={() => onPay(paymentId)}>
              Pay with UPI (simulated)
            </button>
          )}
        </>
      );
    case "interactive": {
      const interactive = body.interactive;
      if (interactive.type === "button") {
        return (
          <>
            <WhatsAppText text={interactive.body.text} />
            {interactive.footer && <div className="bubble-footer">{interactive.footer.text}</div>}
            <div className="bubble-buttons">
              {interactive.action.buttons.map((button) => (
                <button
                  key={button.reply.id}
                  className="bubble-button"
                  disabled={!onButtonTap}
                  onClick={() => onButtonTap?.(button.reply.id, button.reply.title)}
                >
                  {button.reply.title}
                </button>
              ))}
            </div>
          </>
        );
      }
      if (interactive.type === "order_details") {
        const total = interactive.action.parameters.total_amount.value / interactive.action.parameters.total_amount.offset;
        return (
          <div className="order-card">
            <div className="order-card-header">🧾 {interactive.action.parameters.order.items[0]?.name ?? "Order"}</div>
            <WhatsAppText text={interactive.body.text} />
            <div className="order-card-total">
              <span>Total</span>
              <strong>{formatRupees(total)}</strong>
            </div>
            {canPay ? (
              <button className="pay-button" onClick={() => onPay(paymentId)}>
                Review and pay (simulated)
              </button>
            ) : (
              <div className="order-card-action">Review and pay</div>
            )}
          </div>
        );
      }
      return (
        <div className="order-card status">
          <div className="order-card-header">Order {interactive.action.parameters.order.status}</div>
          <WhatsAppText text={interactive.body.text} />
        </div>
      );
    }
    case "location":
      return (
        <a className="location-card" href={`https://www.google.com/maps?q=${body.location.latitude},${body.location.longitude}`} target="_blank" rel="noreferrer">
          <span className="location-pin">📍</span>
          <span>
            <strong>{body.location.name}</strong>
            <br />
            <small>{body.location.address}</small>
          </span>
        </a>
      );
    case "image":
      return (
        <figure className="image-message">
          <img src={body.image.link} alt={body.image.caption ?? "Photo"} loading="lazy" />
          {body.image.caption && <figcaption>{body.image.caption}</figcaption>}
        </figure>
      );
    case "template":
      return (
        <div className="template-message">
          <small>Template “{body.template.name}”</small>
          <div>
            {body.template.components
              .flatMap((component) => (component.type === "body" ? (component.parameters ?? []).map((parameter) => parameter.text ?? "") : []))
              .join(" · ")}
          </div>
        </div>
      );
  }
}
