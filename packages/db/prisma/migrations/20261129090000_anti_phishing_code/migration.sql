-- Personal anti-phishing code: 4-20 letters and digits the user chooses in Settings → Security.
-- Every email INRENT sends to the user's address shows it in a box at the top, so a phishing email
-- (which cannot know it) stands out. Nullable and additive: existing users start without a code.

-- AlterTable
ALTER TABLE "user" ADD COLUMN     "antiPhishingCode" TEXT;
