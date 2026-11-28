import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { AuthCard } from "@/components/auth/auth-card";
import { TwoFactorForm } from "@/components/auth/auth-forms";
import Link from "@/components/ui/link";
import { safeRedirect } from "@/lib/hosts";
import { getSession } from "@/lib/session";

export const metadata: Metadata = { title: "Two-factor authentication", robots: { index: false } };

/** Second step of a sign-in for accounts with two-factor authentication (see lib/two-factor.ts). */
export default async function TwoFactorPage({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const { next } = await searchParams;
  if (await getSession()) redirect(safeRedirect(typeof next === "string" ? next : null));
  return (
    <AuthCard
      title="Two-factor authentication"
      description="One more step to sign in to your INRENT account."
      footer={
        <>
          Lost your phone and your backup codes?{" "}
          <Link href="/support" className="text-accent hover:underline">
            Contact support
          </Link>{" "}
          from the email address on your account and we&apos;ll verify it&apos;s you before restoring access.
        </>
      }
    >
      <Suspense>
        <TwoFactorForm />
      </Suspense>
    </AuthCard>
  );
}
