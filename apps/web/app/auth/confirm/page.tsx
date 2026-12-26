import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { PRODUCT_NAME } from "../../../lib/brand";
import { isSignInType } from "../../../lib/email/magicLink";
import { SIGN_IN_COOKIE } from "../../../lib/security";
import { confirmSignIn } from "./actions";

// The link in the sign-in email lands here. Opening it changes nothing: a session starts only when
// the person presses Continue (decision 051), so a link someone else sent, or a mail scanner that
// opens links, signs nobody in.
export default async function ConfirmSignIn({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  const { token_hash: tokenHash, type } = query;
  if (typeof tokenHash !== "string" || !tokenHash || typeof type !== "string" || !isSignInType(type)) redirect("/login?error=link");
  const askedHere = (await cookies()).has(SIGN_IN_COOKIE);

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-6 px-6">
      <p className="flex items-center gap-2 font-semibold"><img src="/favicon.svg" alt="" width={28} height={28} className="h-7 w-7" />{PRODUCT_NAME}</p>
      <h1 className="text-2xl font-semibold">Finish signing in</h1>
      {!askedHere && (
        <p className="rounded-md border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          This sign-in link was not requested in this browser. Continue only if you asked for it yourself. If someone sent it to you, close this page.
        </p>
      )}
      <form action={confirmSignIn}>
        <input type="hidden" name="token_hash" value={tokenHash} />
        <input type="hidden" name="type" value={type} />
        <button type="submit" className="rounded-md bg-slate-950 px-4 py-2 font-medium text-white hover:bg-slate-800">Continue</button>
      </form>
    </main>
  );
}
