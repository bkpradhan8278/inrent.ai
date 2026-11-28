"use client";

import { createAuthClient } from "better-auth/react";
import { emailOTPClient, magicLinkClient, phoneNumberClient, twoFactorClient } from "better-auth/client/plugins";

// twoFactorClient adds authClient.twoFactor.*; sign-in forms read `twoFactorRedirect` themselves (they know where to continue).
export const authClient = createAuthClient({ plugins: [magicLinkClient(), phoneNumberClient(), emailOTPClient(), twoFactorClient()] });

export const { useSession, signIn, signUp, signOut } = authClient;
