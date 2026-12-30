"use client";

import { Field, SelectInput } from "../onboarding/components/form-parts";
import type { ManagedScout } from "./scout-contracts";

/** Keeps the email schedule and optional immediate delivery together until the owner saves. */
export function EditScoutAlerts({
  alerts,
  update,
  disabled,
}: {
  alerts: ManagedScout["alerts"];
  update: (alerts: ManagedScout["alerts"]) => void;
  disabled: boolean;
}) {
  const email = alerts.frequency !== "dashboard";
  const quiet = alerts.quietHours ?? { start: "20:00", end: "08:00" };

  /** Weekly and dashboard-only choices never inherit immediate delivery. */
  function frequency(value: ManagedScout["alerts"]["frequency"]): void {
    update({
      ...alerts,
      frequency: value,
      consent: value !== "dashboard",
      immediateAlerts: value === "daily" && Boolean(alerts.immediateAlerts),
      promptAlerts: value === "dashboard" ? false : alerts.promptAlerts,
    });
  }

  return (
    <fieldset className="workspace-edit-section" disabled={disabled}>
      <legend>Your alerts</legend>
      <div className="workspace-edit-fields">
        <div className="scout-field">
          <label htmlFor="edit-frequency">How would you like updates?</label>
          <SelectInput
            id="edit-frequency"
            value={alerts.frequency}
            onChange={(e) =>
              frequency(e.target.value as ManagedScout["alerts"]["frequency"])
            }
          >
            <option value="daily">Daily digest</option>
            <option value="weekly">Weekly digest</option>
            <option value="dashboard">Dashboard only</option>
          </SelectInput>
        </div>
        {email && (
          <>
            <div className="workspace-edit-grid">
              <Field
                id="edit-timezone"
                label="Timezone"
                list="edit-timezones"
                value={alerts.timezone}
                onChange={(e) =>
                  update({ ...alerts, timezone: e.target.value })
                }
                help="For example: Africa/Lagos or Europe/London."
              />
              <datalist id="edit-timezones">
                {[
                  "Africa/Lagos",
                  "UTC",
                  "Europe/London",
                  "America/New_York",
                  "America/Los_Angeles",
                  "Asia/Kolkata",
                ].map((value) => (
                  <option key={value} value={value} />
                ))}
              </datalist>
              <Field
                id="edit-delivery"
                label="Digest delivery time"
                type="time"
                value={alerts.deliveryTime}
                onChange={(e) =>
                  update({ ...alerts, deliveryTime: e.target.value })
                }
              />
            </div>
            {alerts.frequency === "weekly" && (
              <div className="scout-field">
                <label htmlFor="edit-weekday">Delivery day</label>
                <SelectInput
                  id="edit-weekday"
                  value={alerts.weekday}
                  onChange={(e) =>
                    update({ ...alerts, weekday: e.target.value })
                  }
                >
                  {[
                    "Monday",
                    "Tuesday",
                    "Wednesday",
                    "Thursday",
                    "Friday",
                    "Saturday",
                    "Sunday",
                  ].map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </SelectInput>
              </div>
            )}
            <p>
              Your digest can include one reminder for a still-open match after
              48 hours. Hide it or mark it as applied to skip the reminder.
            </p>
            {alerts.frequency === "daily" && (
              <label className="workspace-check">
                <input
                  type="checkbox"
                  checked={alerts.immediateAlerts ?? false}
                  onChange={(event) =>
                    update({
                      ...alerts,
                      immediateAlerts: event.target.checked,
                      promptAlerts: false,
                    })
                  }
                />
                <span>
                  Email new matches immediately
                  <small>
                    Get new matches as soon as your scout finds them.
                  </small>
                </span>
              </label>
            )}
            {!alerts.immediateAlerts && (
              <label className="workspace-check">
                <input
                  type="checkbox"
                  checked={alerts.promptAlerts}
                  onChange={(e) =>
                    update({ ...alerts, promptAlerts: e.target.checked })
                  }
                />
                <span>
                  Also send prompt alerts when all assessed requirements are
                  supported.
                  <small>
                    At most one per 24 hours across your scouts, outside quiet
                    hours.
                  </small>
                </span>
              </label>
            )}
            {alerts.promptAlerts && (
              <div className="workspace-edit-grid">
                <Field
                  id="edit-quiet-start"
                  label="Quiet hours start"
                  type="time"
                  value={quiet.start}
                  onChange={(e) =>
                    update({
                      ...alerts,
                      quietHours: { ...quiet, start: e.target.value },
                    })
                  }
                />
                <Field
                  id="edit-quiet-end"
                  label="Quiet hours end"
                  type="time"
                  value={quiet.end}
                  onChange={(e) =>
                    update({
                      ...alerts,
                      quietHours: { ...quiet, end: e.target.value },
                    })
                  }
                />
              </div>
            )}
          </>
        )}
        {!email && (
          <p>
            See opportunities on your dashboard. Opportunity emails are off for
            this scout.
          </p>
        )}
      </div>
    </fieldset>
  );
}
