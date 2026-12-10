import { useState } from "react";
import type { FormEvent } from "react";
import { api } from "../api";
import { formatDate, formatDateTime, formatRupees, humanize, usePolling } from "../format";
import type { Booking, BookingStatus, Catalog, ResortSettings } from "../types";

const STATUS_FILTERS: Array<BookingStatus | "all"> = ["all", "held", "payment_received", "confirmed", "expired", "cancelled"];

export function BookingsPage() {
  const [statusFilter, setStatusFilter] = useState<BookingStatus | "all">("all");
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const { data: bookings, reload } = usePolling(() => api.get<Booking[]>(`/api/bookings?status=${statusFilter}`), 6000, [statusFilter]);

  const act = async (bookingId: number, action: "confirm" | "mark-paid" | "cancel") => {
    const prompts = {
      confirm: "Confirm this booking and tell the guest?",
      "mark-paid": "Record the advance as paid offline (cash or bank transfer)?",
      cancel: "Cancel this booking? Refunds are not automatic.",
    };
    if (!window.confirm(prompts[action])) return;
    setError(null);
    try {
      await api.post(`/api/bookings/${bookingId}/${action}`);
      await reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  return (
    <div className="content-page">
      <div className="page-header">
        <h2>Bookings</h2>
        <div className="button-row">
          <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as BookingStatus | "all")}>
            {STATUS_FILTERS.map((status) => (
              <option key={status} value={status}>
                {status === "all" ? "All statuses" : humanize(status)}
              </option>
            ))}
          </select>
          <button className="primary" onClick={() => setShowForm(!showForm)}>
            {showForm ? "Close" : "+ Add booking or block"}
          </button>
        </div>
      </div>
      <p className="muted">
        Rooms or dates sold elsewhere (walk-ins, phone, MakeMyTrip, Booking.com) must be added here, or the bot can sell them twice.
      </p>
      {showForm && (
        <ManualBookingForm
          onSaved={async () => {
            setShowForm(false);
            await reload();
          }}
        />
      )}
      {error && <div className="error-text">{error}</div>}
      <table className="data-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Guest</th>
            <th>What</th>
            <th>When</th>
            <th>Total</th>
            <th>Advance</th>
            <th>Status</th>
            <th>Payments</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {bookings?.map((booking) => (
            <tr key={booking.id}>
              <td>{booking.id}</td>
              <td>
                {booking.guestName}
                {booking.contactPhone && <div className="muted small">+{booking.contactPhone}</div>}
                <div className="muted small">{humanize(booking.source)}</div>
              </td>
              <td>
                {booking.bookingKind === "room_stay" ? `${booking.roomTypeName ?? "Room"} × ${booking.roomsCount}` : `${booking.eventSpaceName ?? "Venue"}, ${booking.guestCount ?? "?"} guests`}
                {booking.cateringPackageName && <div className="muted small">{booking.cateringPackageName}</div>}
                {booking.perksPromised.length > 0 && <div className="small">🎁 {booking.perksPromised.join(", ")}</div>}
              </td>
              <td>
                {booking.bookingKind === "room_stay" ? (
                  <>
                    {formatDate(booking.checkInDate)}
                    <div className="muted small">to {formatDate(booking.checkOutDate)}</div>
                  </>
                ) : (
                  <>
                    {formatDate(booking.eventDate)}
                    <div className="muted small">{humanize(booking.eventSlot ?? "")}</div>
                  </>
                )}
              </td>
              <td>{formatRupees(booking.totalRupees)}</td>
              <td>{formatRupees(booking.advanceRupees)}</td>
              <td>
                <span className={`status status-${booking.status}`}>{humanize(booking.status)}</span>
                {booking.status === "held" && <div className="muted small">until {formatDateTime(booking.holdExpiresAt)}</div>}
              </td>
              <td className="small">
                {booking.payments?.map((payment) => (
                  <div key={payment.id}>
                    {humanize(payment.provider)} {formatRupees(payment.amountRupees)}: <strong>{payment.status}</strong>
                  </div>
                ))}
              </td>
              <td className="actions-cell">
                {booking.status === "payment_received" && (
                  <button className="primary small-button" onClick={() => act(booking.id, "confirm")}>
                    Confirm
                  </button>
                )}
                {(booking.status === "held" || booking.status === "expired") && booking.advanceRupees > 0 && (
                  <button className="small-button" onClick={() => act(booking.id, "mark-paid")}>
                    Mark paid
                  </button>
                )}
                {booking.status !== "cancelled" && (
                  <button className="small-button danger" onClick={() => act(booking.id, "cancel")}>
                    Cancel
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {bookings?.length === 0 && <div className="empty-state">No bookings.</div>}
    </div>
  );
}

function ManualBookingForm({ onSaved }: { onSaved: () => Promise<void> }) {
  const { data } = usePolling(() => api.get<{ settings: ResortSettings; catalog: Catalog }>("/api/settings"), 600000, []);
  const [form, setForm] = useState({
    bookingKind: "room_stay" as "room_stay" | "event",
    source: "staff" as "staff" | "blocked",
    guestName: "",
    roomTypeId: "",
    roomsCount: "1",
    checkInDate: "",
    checkOutDate: "",
    eventSpaceId: "",
    eventDate: "",
    eventSlot: "full_day",
    guestCount: "",
    totalRupees: "0",
    notes: "",
    allowOverbooking: false,
  });
  const [error, setError] = useState<string | null>(null);
  const update = (field: keyof typeof form, value: string | boolean) => setForm({ ...form, [field]: value });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const isStay = form.bookingKind === "room_stay";
    try {
      await api.post("/api/bookings", {
        bookingKind: form.bookingKind,
        source: form.source,
        guestName: form.guestName || (form.source === "blocked" ? "Blocked" : ""),
        roomTypeId: isStay ? Number(form.roomTypeId) : null,
        roomsCount: isStay ? Number(form.roomsCount) : null,
        checkInDate: isStay ? form.checkInDate : null,
        checkOutDate: isStay ? form.checkOutDate : null,
        eventSpaceId: isStay ? null : Number(form.eventSpaceId),
        eventDate: isStay ? null : form.eventDate,
        eventSlot: isStay ? null : form.eventSlot,
        guestCount: isStay || !form.guestCount ? null : Number(form.guestCount),
        totalRupees: Number(form.totalRupees || 0),
        notes: form.notes,
        allowOverbooking: form.allowOverbooking,
      });
      await onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const catalog = data?.catalog;
  return (
    <form className="panel form-grid" onSubmit={submit}>
      <label>
        Type
        <select value={form.bookingKind} onChange={(event) => update("bookingKind", event.target.value)}>
          <option value="room_stay">Room stay</option>
          <option value="event">Event</option>
        </select>
      </label>
      <label>
        Kind
        <select value={form.source} onChange={(event) => update("source", event.target.value)}>
          <option value="staff">Booking taken by staff / another site</option>
          <option value="blocked">Block (maintenance, owner use)</option>
        </select>
      </label>
      <label>
        Guest name / reason
        <input value={form.guestName} onChange={(event) => update("guestName", event.target.value)} required={form.source === "staff"} />
      </label>
      {form.bookingKind === "room_stay" ? (
        <>
          <label>
            Room type
            <select value={form.roomTypeId} onChange={(event) => update("roomTypeId", event.target.value)} required>
              <option value="">Choose…</option>
              {catalog?.roomTypes.filter((room) => room.isActive).map((room) => (
                <option key={room.id} value={room.id}>
                  {room.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Rooms
            <input type="number" min={1} value={form.roomsCount} onChange={(event) => update("roomsCount", event.target.value)} />
          </label>
          <label>
            Check-in
            <input type="date" value={form.checkInDate} onChange={(event) => update("checkInDate", event.target.value)} required />
          </label>
          <label>
            Check-out
            <input type="date" value={form.checkOutDate} onChange={(event) => update("checkOutDate", event.target.value)} required />
          </label>
        </>
      ) : (
        <>
          <label>
            Space
            <select value={form.eventSpaceId} onChange={(event) => update("eventSpaceId", event.target.value)} required>
              <option value="">Choose…</option>
              {catalog?.eventSpaces.filter((space) => space.isActive).map((space) => (
                <option key={space.id} value={space.id}>
                  {space.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Date
            <input type="date" value={form.eventDate} onChange={(event) => update("eventDate", event.target.value)} required />
          </label>
          <label>
            Slot
            <select value={form.eventSlot} onChange={(event) => update("eventSlot", event.target.value)}>
              <option value="full_day">Full day</option>
              <option value="morning">Morning</option>
              <option value="evening">Evening</option>
            </select>
          </label>
          <label>
            Guests
            <input type="number" min={1} value={form.guestCount} onChange={(event) => update("guestCount", event.target.value)} />
          </label>
        </>
      )}
      <label>
        Total (₹)
        <input type="number" min={0} value={form.totalRupees} onChange={(event) => update("totalRupees", event.target.value)} />
      </label>
      <label className="wide">
        Notes
        <input value={form.notes} onChange={(event) => update("notes", event.target.value)} />
      </label>
      <label className="checkbox">
        <input type="checkbox" checked={form.allowOverbooking} onChange={(event) => update("allowOverbooking", event.target.checked)} />
        Allow overbooking
      </label>
      {error && <div className="error-text wide">{error}</div>}
      <div className="wide">
        <button className="primary">Save</button>
      </div>
    </form>
  );
}
