import { env } from "cloudflare:workers";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { mode } from "../../lib/billing";
import { brandFrom, PRODUCT_NAME } from "../../lib/brand";
import { isEmail, messageFor, safeNext, SIGN_IN_COOKIE } from "../../lib/security";
import { currentUser } from "../../lib/supabase";
import { authCopy, loginUrl } from "../../lib/signup";
import { sendMagicLink } from "./actions";

const ERRORS: Record<string, string> = {
  email: "Enter a valid email address.",
  rate: "Too many sign-in emails. Wait a minute, then try again.",
  link: "That sign-in link is invalid or expired. Ask for a new one.",
};

export default async function Login({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const params = await searchParams;
  if (await currentUser()) redirect(safeNext(params.next));
  const error = messageFor(ERRORS, params.error);
  const copy = authCopy(params, mode() === "stripe");
  const brand = brandFrom(env);
  const next = safeNext(params.next, "");
  // The address this browser last asked a link for: shown after a send, and kept in the form after an error.
  const held = (await cookies()).get(SIGN_IN_COOKIE)?.value;
  const address = isEmail(held) ? held : undefined;
  const hidden = (
    <>
      {next && <input type="hidden" name="next" value={next} />}
      {copy.signup && <input type="hidden" name="signup" value="1" />}
    </>
  );

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-6 px-6">
      <p className="flex items-center gap-2 font-semibold"><img src="/favicon.svg" alt="" width={28} height={28} className="h-7 w-7" />{PRODUCT_NAME}</p>
      <h1 className="text-2xl font-semibold">{copy.heading}</h1>
      {copy.plan && <p className="rounded-md border border-slate-200 bg-white p-3 text-sm text-slate-700">{copy.plan}</p>}
      {params.sent ? (
        <>
          <div className="rounded-md border border-emerald-200 bg-emerald-50 p-4 text-emerald-900">
            <p>Check your email for a sign-in link. It works once and expires in 1 hour.</p>
            {address && <p className="mt-2 text-sm">We sent it to <strong className="break-all">{address}</strong>. Not there? Look in your spam folder.</p>}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
            {address && (
              <form action={sendMagicLink}>
                {hidden}
                <input type="hidden" name="email" value={address} />
                <button type="submit" className="font-medium underline underline-offset-2">Send it again</button>
              </form>
            )}
            <a href={loginUrl({ signup: copy.signup, next })} className="underline underline-offset-2">Use another address</a>
          </div>
        </>
      ) : (
        <form action={sendMagicLink} className="flex flex-col gap-3">
          {hidden}
          <label htmlFor="email" className="text-sm font-medium">Work email</label>
          <input id="email" name="email" type="email" required autoComplete="email" defaultValue={error ? address : undefined}
            className="rounded-md border border-slate-300 px-3 py-2" placeholder="you@company.com" />
          <button type="submit" className="rounded-md bg-slate-950 px-4 py-2 font-medium text-white hover:bg-slate-800">
            {copy.button}
          </button>
        </form>
      )}
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      <p className="text-sm text-slate-600">{copy.note}</p>
      {(brand.termsUrl || brand.privacyUrl || brand.supportEmail) && (
        <p className="flex flex-wrap gap-x-4 text-xs text-slate-500">
          {brand.termsUrl && <a href={brand.termsUrl} className="underline-offset-2 hover:underline">Terms</a>}
          {brand.privacyUrl && <a href={brand.privacyUrl} className="underline-offset-2 hover:underline">Privacy</a>}
          {brand.supportEmail && <a href={`mailto:${brand.supportEmail}`} className="underline-offset-2 hover:underline">{brand.supportEmail}</a>}
        </p>
      )}
    </main>
  );
}
