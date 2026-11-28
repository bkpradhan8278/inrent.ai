/** Small formatting helpers for the two-factor screens (shared by server actions and client components). */

/** The base32 key inside an otpauth:// URI, for people who type it into their app by hand. */
export function totpSecretFromUri(uri: string): string {
  try {
    return new URL(uri).searchParams.get("secret") ?? "";
  } catch {
    return "";
  }
}

/** "JBSWY3DPEHPK3PXP" → "JBSW Y3DP EHPK 3PXP": easier to read aloud and type. */
export function groupSecret(secret: string): string {
  return secret.replace(/\s+/g, "").replace(/(.{4})(?=.)/g, "$1 ");
}

/** "someone@gmail.com" → "s•••e@gmail.com": enough to recognise the address, not to harvest it. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "your email";
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const shown = local.length <= 2 ? `${local[0]}•••` : `${local[0]}•••${local[local.length - 1]}`;
  return `${shown}@${domain}`;
}

/** Plain-text file content for "Download backup codes". */
export function backupCodesFile(codes: string[], account: string, createdAt: Date = new Date()): string {
  return [
    "INRENT two-factor backup codes",
    `Account: ${account}`,
    `Created: ${createdAt.toISOString().slice(0, 10)}`,
    "",
    "Each code works once, in place of a code from your authenticator app.",
    "Keep them somewhere safe and private, like a password manager.",
    "",
    ...codes,
    "",
  ].join("\n");
}
