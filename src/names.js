// Sign-in is "name + PIN". Under the hood each name maps to a private
// Firebase email/password account; no email is ever sent.
export const normalizeName = (name) => String(name).trim().replace(/\s+/g, ' ');
export function nameToEmail(name) {
  const key = normalizeName(name).toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '');
  if (!key) throw new Error('Enter your name.');
  return `${key}@players.playoff-challenge.invalid`;
}
// Firebase needs 6+ character passwords; PINs are 4-8 digits.
export const pinToPassword = (pin) => `pin-${pin}-pc`;
export const validPin = (pin) => /^\d{4,8}$/.test(pin);
