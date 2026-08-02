/** Cloudflare Worker entry point for the vinext-starter template. */
import handler from "vinext/server/app-router-entry";
import { SITE_URL } from "../lib/site";

const CANONICAL_HOST = new URL(SITE_URL).hostname;

// Hostnames that serve duplicate content and must consolidate onto the
// canonical domain. Versioned *.workers.dev preview URLs are left alone.
const REDIRECT_HOSTS = new Set([
  "icecreamempire.it",
  "multiplayer-icecream.dario-6b7.workers.dev",
]);

interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  IMAGES: {
    input(stream: ReadableStream): {
      transform(options: Record<string, unknown>): {
        output(options: { format: string; quality: number }): Promise<{ response(): Response }>;
      };
    };
  };
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

// Image security config. SVG sources with .svg extension auto-skip the
// optimization endpoint on the client side (served directly, no proxy).
// To route SVGs through the optimizer (with security headers), set
// dangerouslyAllowSVG: true in next.config.js and uncomment below:
// const imageConfig: ImageConfig = { dangerouslyAllowSVG: true };

// Header di sicurezza per le pagine HTML. L'API li impostava gia' da sola
// (app/api/game/route.ts), ma le pagine non ne ricevevano nessuno: il gioco era
// incorniciabile in un iframe di terze parti e senza CSP.
//
// Sulla CSP: `script-src` deve includere 'unsafe-inline' perche' React 19 in
// RSC emette script inline senza nonce e GTM ne aggiunge altri, quindi questa
// policy NON ferma un XSS. Il valore sta in `connect-src`, `frame-ancestors`,
// `object-src` e `base-uri`: tolgono i canali di esfiltrazione, che nel modello
// di rischio reale (container GTM compromesso, oggi libero di iniettare
// qualunque JS) sono la cosa da chiudere.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://www.googletagmanager.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https://www.googletagmanager.com https://www.google-analytics.com",
  "connect-src 'self' https://www.googletagmanager.com https://www.google-analytics.com https://*.google-analytics.com https://*.analytics.google.com",
  "font-src 'self' data:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

const PAGE_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), geolocation=(), microphone=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Cross-Origin-Opener-Policy": "same-origin",
  // Report-Only al primo rilascio: va verificata la console su home, gioco,
  // cookie policy e guida.html prima di passare a `Content-Security-Policy`.
  "Content-Security-Policy-Report-Only": CONTENT_SECURITY_POLICY,
};

function withSecurityHeaders(response: Response) {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/html")) return response;

  // Le risposte di vinext possono avere header immutabili: si clona.
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(PAGE_SECURITY_HEADERS)) {
    headers.set(name, value);
  }

  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

const worker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (REDIRECT_HOSTS.has(url.hostname)) {
      url.hostname = CANONICAL_HOST;
      return Response.redirect(url.toString(), 301);
    }

    if (url.pathname === "/_vinext/image") {
      return new Response("Image optimization is disabled.", {
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
        status: 404,
      });
    }

    return withSecurityHeaders(await handler.fetch(request, env, ctx));
  },
};

export default worker;
