// ============================================================
// BUSINESS PHONE   a paid add-on for Business & Enterprise.
//
// Two separate charges:
//   1. the add-on (monthly): dashboard, staff lines, call management, the company's number,
//      recordings up to a monthly allowance
//   2. calling credit (a prepaid wallet): minutes at a fixed price, recordings over the allowance
//
// These are the DEFAULTS (kobo). The super admin can change them (platform_settings
// "phonePricing") without a deploy; see platformSettingsService.
// ============================================================

export const DEFAULT_PHONE_PRICING = Object.freeze({
  monthlyFee: 25_000_00, //           the add-on, per month (includes the company's number)
  includedLines: 10, //               staff with phone access included in the monthly fee
  extraLineFee: 1_500_00, //          each extra staff line, per month
  perMinute: 30_00, //                outgoing calls, fixed price per minute (any network)
  inboundPerMinute: 0, //             incoming calls (0 = free to the company)
  recordingIncludedMinutes: 1000, //  recorded minutes included each month
  recordingPerMinute: 2_00, //        each recorded minute over the allowance
  minTopUp: 5_000_00, //              smallest wallet top-up
  lowBalance: 2_000_00, //            owners are warned below this
  vatPercent: 7.5, //                 added on top of card payments (top-ups and the add-on)
});

// The prices in use: the defaults with the super admin's saved changes laid over them
// (platformSettingsService.applySettings). Read it, never copy it.
export const phonePricing = { ...DEFAULT_PHONE_PRICING };

// "Call my phone" rings the staff member's own phone, then the customer: two legs,
// so each minute uses two minutes of credit. Calling from the browser is one leg.
export const LEGS = { browser: 1, phone: 2 };

export const HOLD_MINUTES = 2; //      credit held when a call starts (released when it ends)
export const GRACE_DAYS = 3; //        add-on unpaid: calls keep working this long
export const MAX_CALL_MINUTES = 240; // a single call is cut off after 4 hours
export const RECORDING_RETENTION_CHOICES = [30, 90, 180, 365];
