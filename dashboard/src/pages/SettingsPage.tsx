import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { api } from "../api";
import type { Catalog, CateringPackage, EventSpace, PriceOverride, ResortSettings, RoomType } from "../types";

type SaveState = { kind: "idle" } | { kind: "saving" } | { kind: "saved" } | { kind: "error"; message: string };

function Section({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section className="panel settings-section">
      <h3>{title}</h3>
      {description && <p className="muted">{description}</p>}
      {children}
    </section>
  );
}

function TextInput({ label, value, onChange, hint }: { label: string; value: string; onChange: (value: string) => void; hint?: string }) {
  return (
    <label>
      {label}
      <input value={value} onChange={(event) => onChange(event.target.value)} />
      {hint && <small className="muted">{hint}</small>}
    </label>
  );
}

function NumberInput({ label, value, onChange, step, hint }: { label: string; value: number; onChange: (value: number) => void; step?: number; hint?: string }) {
  return (
    <label>
      {label}
      <input type="number" step={step ?? 1} value={Number.isFinite(value) ? value : ""} onChange={(event) => onChange(Number(event.target.value))} />
      {hint && <small className="muted">{hint}</small>}
    </label>
  );
}

function LongText({ label, value, onChange, rows = 4 }: { label: string; value: string; onChange: (value: string) => void; rows?: number }) {
  return (
    <label className="wide">
      {label}
      <textarea rows={rows} value={value} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

function LinesInput({ label, values, onChange, hint }: { label: string; values: string[]; onChange: (values: string[]) => void; hint?: string }) {
  const [text, setText] = useState(values.join("\n"));
  useEffect(() => setText(values.join("\n")), [values]);
  return (
    <label className="wide">
      {label}
      <textarea
        rows={Math.max(3, values.length + 1)}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          onChange(
            event.target.value
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean),
          );
        }}
      />
      {hint && <small className="muted">{hint}</small>}
    </label>
  );
}

function Checkbox({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="checkbox">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      {label}
    </label>
  );
}

function SaveButton({ state, onSave, label }: { state: SaveState; onSave: () => void; label: string }) {
  return (
    <div className="save-row">
      <button className="primary" disabled={state.kind === "saving"} onClick={onSave}>
        {state.kind === "saving" ? "Saving…" : label}
      </button>
      {state.kind === "saved" && <span className="success-text">Saved ✓</span>}
      {state.kind === "error" && <span className="error-text">{state.message}</span>}
    </div>
  );
}

const WEEKDAY_NIGHT_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function SettingsPage() {
  const [settings, setSettings] = useState<ResortSettings | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [settingsSave, setSettingsSave] = useState<SaveState>({ kind: "idle" });
  const [catalogSave, setCatalogSave] = useState<SaveState>({ kind: "idle" });
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<{ settings: ResortSettings; catalog: Catalog }>("/api/settings")
      .then((result) => {
        setSettings(result.settings);
        setCatalog(result.catalog);
      })
      .catch((caught: unknown) => setLoadError(caught instanceof Error ? caught.message : String(caught)));
  }, []);

  if (loadError) return <div className="error-text padded">{loadError}</div>;
  if (!settings || !catalog) return <div className="empty-state">Loading…</div>;

  const update = (change: (draft: ResortSettings) => void) => {
    const next = structuredClone(settings);
    change(next);
    setSettings(next);
    setSettingsSave({ kind: "idle" });
  };

  const saveSettings = async () => {
    setSettingsSave({ kind: "saving" });
    try {
      setSettings(await api.put<ResortSettings>("/api/settings", settings));
      setSettingsSave({ kind: "saved" });
    } catch (caught) {
      setSettingsSave({ kind: "error", message: caught instanceof Error ? caught.message : String(caught) });
    }
  };

  const saveCatalog = async () => {
    setCatalogSave({ kind: "saving" });
    try {
      setCatalog(await api.put<Catalog>("/api/catalog", catalog));
      setCatalogSave({ kind: "saved" });
    } catch (caught) {
      setCatalogSave({ kind: "error", message: caught instanceof Error ? caught.message : String(caught) });
    }
  };

  const updateCatalog = (change: (draft: Catalog) => void) => {
    const next = structuredClone(catalog);
    change(next);
    setCatalog(next);
    setCatalogSave({ kind: "idle" });
  };

  const automation = settings.automation;
  const profile = settings.resortProfile;

  return (
    <div className="content-page settings">
      <div className="page-header">
        <h2>Settings</h2>
        <SaveButton state={settingsSave} onSave={saveSettings} label="Save settings" />
      </div>

      <Section title="Going live" description="The seeded prices, policies and location are demo data. Replace them below, then untick this box.">
        <Checkbox label="Using demo data (keeps a live number in draft-only mode)" checked={settings.setup.usingDemoData} onChange={(checked) => update((draft) => void (draft.setup.usingDemoData = checked))} />
      </Section>

      <Section title="How the bot replies">
        <div className="mode-picker">
          {(
            [
              ["off", "Off", "Stores messages and alerts the team. Sends nothing to guests."],
              ["suggestive", "Suggestive", "Claude drafts every reply. Staff approve or edit in the Inbox. Safest way to start."],
              ["autopilot", "Autopilot", "Claude replies, negotiates within your limits and sends payment requests on its own, 24/7."],
            ] as const
          ).map(([value, title, description]) => (
            <label key={value} className={`mode-option ${automation.mode === value ? "selected" : ""}`}>
              <input type="radio" name="mode" checked={automation.mode === value} onChange={() => update((draft) => void (draft.automation.mode = value))} />
              <strong>{title}</strong>
              <span className="muted small">{description}</span>
            </label>
          ))}
        </div>
        <div className="form-grid">
          <NumberInput
            label="Reply delay (seconds)"
            value={automation.replyDelaySeconds}
            onChange={(value) => update((draft) => void (draft.automation.replyDelaySeconds = value))}
            hint="Waits for the guest to finish typing. Each new message restarts the wait."
          />
          <Checkbox label="Follow up when a guest goes quiet mid-deal" checked={automation.followUps.enabled} onChange={(checked) => update((draft) => void (draft.automation.followUps.enabled = checked))} />
          <NumberInput label="Follow up after (hours)" step={0.5} value={automation.followUps.afterHours} onChange={(value) => update((draft) => void (draft.automation.followUps.afterHours = value))} />
          <NumberInput label="Max follow-ups" value={automation.followUps.maxCount} onChange={(value) => update((draft) => void (draft.automation.followUps.maxCount = value))} />
          <Checkbox label="Check-in reminder (day before)" checked={automation.checkInReminder.enabled} onChange={(checked) => update((draft) => void (draft.automation.checkInReminder.enabled = checked))} />
          <NumberInput label="Send reminder at (hour, India time)" value={automation.checkInReminder.sendAtHour} onChange={(value) => update((draft) => void (draft.automation.checkInReminder.sendAtHour = value))} />
          <Checkbox label="Visit and call reminders" checked={automation.visitReminder.enabled} onChange={(checked) => update((draft) => void (draft.automation.visitReminder.enabled = checked))} />
          <NumberInput label="Remind minutes before" value={automation.visitReminder.minutesBefore} onChange={(value) => update((draft) => void (draft.automation.visitReminder.minutesBefore = value))} />
          <TextInput label="Visiting hours from (HH:MM)" value={automation.visitingHours.start} onChange={(value) => update((draft) => void (draft.automation.visitingHours.start = value))} />
          <TextInput label="Visiting hours until (HH:MM)" value={automation.visitingHours.end} onChange={(value) => update((draft) => void (draft.automation.visitingHours.end = value))} />
        </div>
      </Section>

      <Section
        title="WhatsApp templates"
        description="Needed for messages sent more than 24 hours after the guest's last message (reminders, follow-ups, team alerts). Create them in WhatsApp Manager, wait for approval, then enter the exact names. See docs/whatsapp-templates.md."
      >
        <div className="form-grid">
          <TextInput label="Check-in reminder template" value={automation.templates.checkInReminder} onChange={(value) => update((draft) => void (draft.automation.templates.checkInReminder = value))} />
          <TextInput label="Visit reminder template" value={automation.templates.visitReminder} onChange={(value) => update((draft) => void (draft.automation.templates.visitReminder = value))} />
          <TextInput label="Team alert template" value={automation.templates.teamAlert} onChange={(value) => update((draft) => void (draft.automation.templates.teamAlert = value))} />
          <TextInput label="Follow-up template" value={automation.templates.followUp} onChange={(value) => update((draft) => void (draft.automation.templates.followUp = value))} />
          <TextInput label="Template language code" value={automation.templates.languageCode} onChange={(value) => update((draft) => void (draft.automation.templates.languageCode = value))} />
        </div>
      </Section>

      <Section title="Resort profile" description="Everything the bot may tell guests. If it's not here, the bot hands off to the team.">
        <div className="form-grid">
          <TextInput label="Name" value={profile.name} onChange={(value) => update((draft) => void (draft.resortProfile.name = value))} />
          <TextInput label="Staff contact name (bot speaks for)" value={profile.staffContactName} onChange={(value) => update((draft) => void (draft.resortProfile.staffContactName = value))} />
          <LongText label="Short description" rows={2} value={profile.shortDescription} onChange={(value) => update((draft) => void (draft.resortProfile.shortDescription = value))} />
          <LongText label="Address" rows={2} value={profile.address} onChange={(value) => update((draft) => void (draft.resortProfile.address = value))} />
          <TextInput label="Google Maps link" value={profile.googleMapsUrl} onChange={(value) => update((draft) => void (draft.resortProfile.googleMapsUrl = value))} />
          <NumberInput
            label="Latitude"
            step={0.000001}
            value={profile.location?.latitude ?? Number.NaN}
            onChange={(value) => update((draft) => void (draft.resortProfile.location = Number.isFinite(value) ? { latitude: value, longitude: draft.resortProfile.location?.longitude ?? 0 } : null))}
            hint="Taken from Justdial. Confirm the pin before going live."
          />
          <NumberInput
            label="Longitude"
            step={0.000001}
            value={profile.location?.longitude ?? Number.NaN}
            onChange={(value) => update((draft) => void (draft.resortProfile.location = Number.isFinite(value) ? { latitude: draft.resortProfile.location?.latitude ?? 0, longitude: value } : null))}
          />
          <TextInput label="Check-in time" value={profile.checkInTime} onChange={(value) => update((draft) => void (draft.resortProfile.checkInTime = value))} />
          <TextInput label="Check-out time" value={profile.checkOutTime} onChange={(value) => update((draft) => void (draft.resortProfile.checkOutTime = value))} />
          <LinesInput label="Amenities (one per line)" values={profile.amenities} onChange={(values) => update((draft) => void (draft.resortProfile.amenities = values))} />
          <LongText label="Policies" value={profile.policies} onChange={(value) => update((draft) => void (draft.resortProfile.policies = value))} />
          <LongText label="Child policy" rows={2} value={profile.childPolicy} onChange={(value) => update((draft) => void (draft.resortProfile.childPolicy = value))} />
          <LongText label="FAQ (parking, decor, DJ, alcohol, pets…)" value={profile.frequentlyAskedQuestions} onChange={(value) => update((draft) => void (draft.resortProfile.frequentlyAskedQuestions = value))} />
        </div>
      </Section>

      <Section title="Pricing and negotiation limits" description="The server enforces these. The bot can never offer below the floor, whatever the guest writes.">
        <div className="form-grid">
          <div className="wide">
            Weekend-rate nights:{" "}
            {WEEKDAY_NIGHT_NAMES.map((name, dayNumber) => (
              <label key={name} className="checkbox inline">
                <input
                  type="checkbox"
                  checked={settings.pricing.weekendNights.includes(dayNumber)}
                  onChange={(event) =>
                    update((draft) => {
                      const nights = new Set(draft.pricing.weekendNights);
                      if (event.target.checked) nights.add(dayNumber);
                      else nights.delete(dayNumber);
                      draft.pricing.weekendNights = [...nights].sort();
                    })
                  }
                />
                {name}
              </label>
            ))}
          </div>
          <Checkbox label="Prices include taxes" checked={settings.pricing.pricesIncludeTaxes} onChange={(checked) => update((draft) => void (draft.pricing.pricesIncludeTaxes = checked))} />
          <TextInput label="Tax note shown to guests" value={settings.pricing.taxNote} onChange={(value) => update((draft) => void (draft.pricing.taxNote = value))} />
          <NumberInput
            label="Maximum discount (%)"
            value={settings.negotiation.maxDiscountPercent}
            onChange={(value) => update((draft) => void (draft.negotiation.maxDiscountPercent = value))}
            hint="The lowest price the bot may agree to is the list price minus this."
          />
          <NumberInput
            label="First counter gives this share of the discount"
            step={0.05}
            value={settings.negotiation.firstCounterShareOfDiscount}
            onChange={(value) => update((draft) => void (draft.negotiation.firstCounterShareOfDiscount = value))}
            hint="0.5 = half the allowed discount on the first ask, the rest on the second."
          />
          <NumberInput label="Round offers to nearest (₹)" value={settings.negotiation.roundToRupees} onChange={(value) => update((draft) => void (draft.negotiation.roundToRupees = value))} />
          <LinesInput
            label="Perks the bot may offer instead of more discount (one per line)"
            values={settings.negotiation.perksBotMayOffer}
            onChange={(values) => update((draft) => void (draft.negotiation.perksBotMayOffer = values))}
          />
          <TextInput label="Pay-today perk" value={settings.negotiation.payTodayPerk} onChange={(value) => update((draft) => void (draft.negotiation.payTodayPerk = value))} />
        </div>
      </Section>

      <Section title="Payments">
        <div className="form-grid">
          <label>
            Payment method
            <select value={settings.payments.mode} onChange={(event) => update((draft) => void (draft.payments.mode = event.target.value as ResortSettings["payments"]["mode"]))}>
              <option value="razorpay_link">Razorpay payment link</option>
              <option value="native_with_link_fallback">WhatsApp payment card, link as fallback</option>
              <option value="whatsapp_native">WhatsApp payment card only</option>
              <option value="off">Off (team collects payment)</option>
            </select>
          </label>
          <TextInput
            label="WhatsApp payment configuration name"
            value={settings.payments.whatsAppPaymentConfigurationName}
            onChange={(value) => update((draft) => void (draft.payments.whatsAppPaymentConfigurationName = value))}
            hint="From WhatsApp Manager → Payments, after linking Razorpay."
          />
          <NumberInput label="Room advance (%)" value={settings.payments.roomAdvancePercent} onChange={(value) => update((draft) => void (draft.payments.roomAdvancePercent = value))} />
          <label>
            How events block a date
            <select value={settings.payments.eventAdvanceKind} onChange={(event) => update((draft) => void (draft.payments.eventAdvanceKind = event.target.value as ResortSettings["payments"]["eventAdvanceKind"]))}>
              <option value="percent">Percent of the event total</option>
              <option value="fixed_token">Fixed token amount</option>
            </select>
          </label>
          {settings.payments.eventAdvanceKind === "percent" ? (
            <NumberInput label="Event advance (%)" value={settings.payments.eventAdvancePercent} onChange={(value) => update((draft) => void (draft.payments.eventAdvancePercent = value))} />
          ) : (
            <NumberInput label="Event token to block a date (₹)" value={settings.payments.eventTokenAmountRupees} onChange={(value) => update((draft) => void (draft.payments.eventTokenAmountRupees = value))} />
          )}
          <NumberInput label="Hold minutes before an unpaid booking lapses" value={settings.payments.holdMinutes} onChange={(value) => update((draft) => void (draft.payments.holdMinutes = value))} hint="Minimum 20." />
          <TextInput label="Merchant address line" value={settings.payments.merchantAddress.addressLine1} onChange={(value) => update((draft) => void (draft.payments.merchantAddress.addressLine1 = value))} />
          <TextInput label="City" value={settings.payments.merchantAddress.city} onChange={(value) => update((draft) => void (draft.payments.merchantAddress.city = value))} />
          <TextInput label="State code" value={settings.payments.merchantAddress.stateCode} onChange={(value) => update((draft) => void (draft.payments.merchantAddress.stateCode = value))} />
          <TextInput label="PIN code" value={settings.payments.merchantAddress.postalCode} onChange={(value) => update((draft) => void (draft.payments.merchantAddress.postalCode = value))} />
        </div>
      </Section>

      <Section title="Team alerts" description="WhatsApp numbers that get alerts: new leads, payments, visits, handoffs. Digits with country code, e.g. 919876543210.">
        <div className="form-grid">
          <LinesInput label="Team numbers (one per line)" values={settings.team.alertPhoneNumbers} onChange={(values) => update((draft) => void (draft.team.alertPhoneNumbers = values))} />
          <Checkbox label="New leads" checked={settings.team.alertsEnabled.newLead} onChange={(checked) => update((draft) => void (draft.team.alertsEnabled.newLead = checked))} />
          <Checkbox label="Payments received" checked={settings.team.alertsEnabled.paymentReceived} onChange={(checked) => update((draft) => void (draft.team.alertsEnabled.paymentReceived = checked))} />
          <Checkbox label="Visits and calls booked" checked={settings.team.alertsEnabled.visitBooked} onChange={(checked) => update((draft) => void (draft.team.alertsEnabled.visitBooked = checked))} />
          <Checkbox label="Handoffs to a human" checked={settings.team.alertsEnabled.handoff} onChange={(checked) => update((draft) => void (draft.team.alertsEnabled.handoff = checked))} />
        </div>
      </Section>

      <SaveButton state={settingsSave} onSave={saveSettings} label="Save settings" />

      <div className="page-header catalog-header">
        <h2>Rooms, spaces and packages</h2>
        <SaveButton state={catalogSave} onSave={saveCatalog} label="Save catalog" />
      </div>
      <CatalogEditor catalog={catalog} update={updateCatalog} />
      <SaveButton state={catalogSave} onSave={saveCatalog} label="Save catalog" />
    </div>
  );
}

function cell<Row>(row: Row, key: keyof Row, onChange: (value: string | number | boolean) => void, kind: "text" | "number" | "checkbox" | "date" = "text") {
  const value = row[key];
  if (kind === "checkbox") return <input type="checkbox" checked={Boolean(value)} onChange={(event) => onChange(event.target.checked)} />;
  if (kind === "number") return <input className="number-cell" type="number" value={Number(value)} onChange={(event) => onChange(Number(event.target.value))} />;
  return <input type={kind} value={String(value ?? "")} onChange={(event) => onChange(event.target.value)} />;
}

function CatalogEditor({ catalog, update }: { catalog: Catalog; update: (change: (draft: Catalog) => void) => void }) {
  const setRoom = (index: number, key: keyof RoomType, value: string | number | boolean) => update((draft) => void ((draft.roomTypes[index] as unknown as Record<string, unknown>)[key] = value));
  const setSpace = (index: number, key: keyof EventSpace, value: string | number | boolean) => update((draft) => void ((draft.eventSpaces[index] as unknown as Record<string, unknown>)[key] = value));
  const setPackage = (index: number, key: keyof CateringPackage, value: string | number | boolean) =>
    update((draft) => void ((draft.cateringPackages[index] as unknown as Record<string, unknown>)[key] = value));
  const setOverride = (index: number, key: keyof PriceOverride, value: string | number | boolean) =>
    update((draft) => void ((draft.priceOverrides[index] as unknown as Record<string, unknown>)[key] = value));

  return (
    <>
      <Section title="Room types" description="Rates per room per night. Extra adult and child charges are per person per night beyond the base occupancy.">
        <div className="table-scroll">
          <table className="data-table compact">
            <thead>
              <tr>
                <th>Name</th>
                <th>Description</th>
                <th>Rooms</th>
                <th>Base adults</th>
                <th>Max adults</th>
                <th>Max kids</th>
                <th>Weekday ₹</th>
                <th>Weekend ₹</th>
                <th>Extra adult ₹</th>
                <th>Extra child ₹</th>
                <th>Photo URLs (https, comma-separated)</th>
                <th>Active</th>
              </tr>
            </thead>
            <tbody>
              {catalog.roomTypes.map((room, index) => (
                <tr key={room.id ?? `new-${index}`}>
                  <td>{cell(room, "name", (value) => setRoom(index, "name", value))}</td>
                  <td>{cell(room, "description", (value) => setRoom(index, "description", value))}</td>
                  <td>{cell(room, "totalRooms", (value) => setRoom(index, "totalRooms", value), "number")}</td>
                  <td>{cell(room, "baseOccupancyAdults", (value) => setRoom(index, "baseOccupancyAdults", value), "number")}</td>
                  <td>{cell(room, "maxAdults", (value) => setRoom(index, "maxAdults", value), "number")}</td>
                  <td>{cell(room, "maxChildren", (value) => setRoom(index, "maxChildren", value), "number")}</td>
                  <td>{cell(room, "weekdayRateRupees", (value) => setRoom(index, "weekdayRateRupees", value), "number")}</td>
                  <td>{cell(room, "weekendRateRupees", (value) => setRoom(index, "weekendRateRupees", value), "number")}</td>
                  <td>{cell(room, "extraAdultRateRupees", (value) => setRoom(index, "extraAdultRateRupees", value), "number")}</td>
                  <td>{cell(room, "extraChildRateRupees", (value) => setRoom(index, "extraChildRateRupees", value), "number")}</td>
                  <td>
                    <input
                      value={room.photoUrls.join(", ")}
                      onChange={(event) =>
                        update(
                          (draft) =>
                            void (draft.roomTypes[index]!.photoUrls = event.target.value
                              .split(",")
                              .map((url) => url.trim())
                              .filter(Boolean)),
                        )
                      }
                    />
                  </td>
                  <td>{cell(room, "isActive", (value) => setRoom(index, "isActive", value), "checkbox")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button
          onClick={() =>
            update((draft) =>
              draft.roomTypes.push({
                name: "New room type",
                description: "",
                totalRooms: 1,
                baseOccupancyAdults: 2,
                maxAdults: 3,
                maxChildren: 1,
                weekdayRateRupees: 4000,
                weekendRateRupees: 5000,
                extraAdultRateRupees: 1000,
                extraChildRateRupees: 500,
                photoUrls: [],
                isActive: true,
                sortOrder: draft.roomTypes.length + 1,
              }),
            )
          }
        >
          + Add room type
        </button>
      </Section>

      <Section title="Event spaces" description="Half-day rental applies to the morning or evening slot. Full day blocks both.">
        <div className="table-scroll">
          <table className="data-table compact">
            <thead>
              <tr>
                <th>Name</th>
                <th>Description</th>
                <th>Seating</th>
                <th>Max guests</th>
                <th>Full day ₹</th>
                <th>Half day ₹</th>
                <th>Photo URLs</th>
                <th>Active</th>
              </tr>
            </thead>
            <tbody>
              {catalog.eventSpaces.map((space, index) => (
                <tr key={space.id ?? `new-${index}`}>
                  <td>{cell(space, "name", (value) => setSpace(index, "name", value))}</td>
                  <td>{cell(space, "description", (value) => setSpace(index, "description", value))}</td>
                  <td>{cell(space, "seatingCapacity", (value) => setSpace(index, "seatingCapacity", value), "number")}</td>
                  <td>{cell(space, "floatingCapacity", (value) => setSpace(index, "floatingCapacity", value), "number")}</td>
                  <td>{cell(space, "fullDayRentalRupees", (value) => setSpace(index, "fullDayRentalRupees", value), "number")}</td>
                  <td>{cell(space, "halfDayRentalRupees", (value) => setSpace(index, "halfDayRentalRupees", value), "number")}</td>
                  <td>
                    <input
                      value={space.photoUrls.join(", ")}
                      onChange={(event) =>
                        update(
                          (draft) =>
                            void (draft.eventSpaces[index]!.photoUrls = event.target.value
                              .split(",")
                              .map((url) => url.trim())
                              .filter(Boolean)),
                        )
                      }
                    />
                  </td>
                  <td>{cell(space, "isActive", (value) => setSpace(index, "isActive", value), "checkbox")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button
          onClick={() =>
            update((draft) =>
              draft.eventSpaces.push({
                name: "New space",
                description: "",
                seatingCapacity: 100,
                floatingCapacity: 150,
                fullDayRentalRupees: 50000,
                halfDayRentalRupees: 30000,
                photoUrls: [],
                isActive: true,
                sortOrder: draft.eventSpaces.length + 1,
              }),
            )
          }
        >
          + Add space
        </button>
      </Section>

      <Section title="Catering and packages" description="Charged per guest. The minimum applies even if fewer guests come.">
        <div className="table-scroll">
          <table className="data-table compact">
            <thead>
              <tr>
                <th>Name</th>
                <th>Description</th>
                <th>Per guest ₹</th>
                <th>Minimum guests</th>
                <th>Active</th>
              </tr>
            </thead>
            <tbody>
              {catalog.cateringPackages.map((pack, index) => (
                <tr key={pack.id ?? `new-${index}`}>
                  <td>{cell(pack, "name", (value) => setPackage(index, "name", value))}</td>
                  <td>{cell(pack, "description", (value) => setPackage(index, "description", value))}</td>
                  <td>{cell(pack, "perGuestRateRupees", (value) => setPackage(index, "perGuestRateRupees", value), "number")}</td>
                  <td>{cell(pack, "minimumGuests", (value) => setPackage(index, "minimumGuests", value), "number")}</td>
                  <td>{cell(pack, "isActive", (value) => setPackage(index, "isActive", value), "checkbox")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button
          onClick={() =>
            update((draft) =>
              draft.cateringPackages.push({ name: "New package", description: "", perGuestRateRupees: 1000, minimumGuests: 50, isActive: true, sortOrder: draft.cateringPackages.length + 1 }),
            )
          }
        >
          + Add package
        </button>
      </Section>

      <Section title="Special dates" description="Multiply prices on peak dates (New Year, Diwali, wedding season). Untick 'discounts allowed' to stop all negotiation on those dates. 'Min rooms for discount' lets only bigger room bookings get a discount (1 = any booking, not used for events). The end date is not included.">
        <div className="table-scroll">
          <table className="data-table compact">
            <thead>
              <tr>
                <th>Label</th>
                <th>Applies to</th>
                <th>From</th>
                <th>Until (not included)</th>
                <th>× Price</th>
                <th>Discounts allowed</th>
                <th>Min rooms for discount</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {catalog.priceOverrides.map((override, index) => (
                <tr key={override.id ?? `new-${index}`}>
                  <td>{cell(override, "label", (value) => setOverride(index, "label", value))}</td>
                  <td>
                    <select value={override.appliesTo} onChange={(event) => setOverride(index, "appliesTo", event.target.value)}>
                      <option value="all">Everything</option>
                      <option value="rooms">Rooms</option>
                      <option value="event_spaces">Event spaces</option>
                    </select>
                  </td>
                  <td>{cell(override, "startDate", (value) => setOverride(index, "startDate", value), "date")}</td>
                  <td>{cell(override, "endDateExclusive", (value) => setOverride(index, "endDateExclusive", value), "date")}</td>
                  <td>
                    <input className="number-cell" type="number" step={0.05} value={override.rateMultiplier} onChange={(event) => setOverride(index, "rateMultiplier", Number(event.target.value))} />
                  </td>
                  <td>{cell(override, "allowDiscount", (value) => setOverride(index, "allowDiscount", value), "checkbox")}</td>
                  <td>{cell(override, "minRoomsForDiscount", (value) => setOverride(index, "minRoomsForDiscount", value), "number")}</td>
                  <td>
                    <button className="small-button danger" onClick={() => update((draft) => void draft.priceOverrides.splice(index, 1))}>
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button
          onClick={() =>
            update((draft) =>
              draft.priceOverrides.push({ label: "Peak date", appliesTo: "all", startDate: "2027-01-01", endDateExclusive: "2027-01-02", rateMultiplier: 1.25, allowDiscount: true, minRoomsForDiscount: 1 }),
            )
          }
        >
          + Add special date
        </button>
      </Section>
    </>
  );
}
