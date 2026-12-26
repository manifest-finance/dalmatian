// The pages a person sees in a browser (connect.ts). One stylesheet and one script, both inline
// and allowed by hash, so a page loads nothing and a stray tag in a name could run nothing.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ApiResponse } from "../app.js";
import type { ChannelType } from "../domain/types.js";
import { LINK_MINUTES } from "../store/types.js";
import { CONNECTOR_NAME } from "./name.js";
import { API_SOURCE, ENGINE_SOURCE } from "./source.js";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]);

// Beside this module in source and beside the bundle when deployed (scripts/build.ts).
const font = (file: string) =>
  `url(data:font/woff2;base64,${readFileSync(new URL(`./assets/${file}.woff2`, import.meta.url)).toString("base64")}) format("woff2")`;

const style = () => `
@font-face{font-family:"Newsreader";font-weight:300;src:${font("Newsreader-Light")}}
@font-face{font-family:"Inter";font-weight:400;src:${font("Inter-Regular")}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:#F2F2F2;color:#494949;font:16px/1.5 "Inter",-apple-system,"Helvetica Neue",Arial,sans-serif}
header{display:flex;align-items:center;gap:12px;min-height:64px;padding:12px 24px;background:#fff;border-bottom:1px solid #000;color:#000}
main{max-width:560px;margin:0 auto;padding:clamp(24px,7vw,64px) 16px 40px;display:flex;flex-direction:column;gap:20px}
h1{margin:0;font:300 clamp(38px,6vw,52px)/1.05 "Newsreader",Georgia,serif;color:#000;text-wrap:balance;overflow-wrap:anywhere}
p,dl,dd,ol{margin:0}
a{color:#0467D6}
b{font-weight:400;color:#000}
.card{display:flex;flex-direction:column;gap:12px;padding:20px;background:#fff;border:1px solid #C7C7C7;border-radius:6px}
.row{display:flex;justify-content:space-between;gap:16px;padding:10px 0;border-bottom:1px solid #C7C7C7}
.row dt{color:#6B6B6B}
.row dd{color:#000;text-align:right;overflow-wrap:anywhere}
label{color:#000}
input,button,.button{width:100%;height:48px;padding:0 12px;border:1px solid #C7C7C7;border-radius:6px;background:#fff;color:#000;font:inherit}
input::placeholder{color:#6B6B6B}
input[aria-invalid]{border-color:#C93500}
button{border-color:#0467D6;background:#0467D6;color:#fff;cursor:pointer}
.button{display:flex;align-items:center;justify-content:center;border-color:#000;text-decoration:none}
:focus-visible{outline:2px solid #0467D6;outline-offset:2px}
.error{color:#C93500}
ol{padding-left:22px;display:flex;flex-direction:column;gap:12px;color:#000}
footer{max-width:560px;margin:0 auto;padding:0 16px 40px;color:#6B6B6B}
`;
const SCRIPT = `
const button = document.getElementById("copy"), field = document.getElementById("address");
button.addEventListener("click", async () => {
  field.select();
  try { await navigator.clipboard.writeText(field.value); button.textContent = "Copied"; }
  catch { button.textContent = "Press copy on your keyboard"; }
});
`;
// The Dalmatian mark, as usedalmatian.com/favicon.svg and the
// Stripe product image (docs/assets/dalmatian-icon-512.png). Inline, so the page still loads nothing.
const LOGO = `<svg aria-hidden="true" width="28" height="28" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#17160F"/><circle cx="16" cy="16" r="11.5" fill="#F2F0EB"/><ellipse cx="12" cy="12.2" rx="3.7" ry="3" transform="rotate(-20 12 12.2)" fill="#17160F"/><ellipse cx="21" cy="19.6" rx="3.2" ry="3.9" transform="rotate(15 21 19.6)" fill="#17160F"/><ellipse cx="11.6" cy="21.2" rx="2.1" ry="1.6" transform="rotate(-10 11.6 21.2)" fill="#17160F"/><circle cx="19.2" cy="10.4" r="2.3" fill="#E9A23B"/></svg>`;

/** A link to another site. It opens in a new tab, so that the steps or a half-filled form stay open here. */
const external = (href: string, text: string) => `<a href="${esc(href)}" target="_blank" rel="noopener">${text}</a>`;

const FOOTER = `<footer>Source code: ${external(ENGINE_SOURCE, "engine")} (AGPL-3.0), ${external(API_SOURCE, "API")} (PolyForm Shield 1.0.0)</footer>`;

const hash = (s: string) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
let css: { text: string; hash: string } | undefined;

/** Headers for every answer under /connect, redirects included. */
export function pageHeaders(): Record<string, string> {
  if (!css) {
    const text = style();
    css = { text, hash: hash(text) };
  }
  return {
    "content-security-policy": `default-src 'none'; style-src ${css.hash}; script-src ${hash(SCRIPT)}; font-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    // Not no-referrer: browsers would then send "Origin: null" with the form, which the post refuses.
    "referrer-policy": "same-origin",
  };
}

function page(status: number, title: string, body: string, script = ""): ApiResponse {
  const headers = { ...pageHeaders(), "content-type": "text/html; charset=utf-8" };
  return {
    status,
    headers,
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)} | Dalmatian</title><style>${css!.text}</style></head><body><header>${LOGO}<span>Dalmatian</span></header><main><h1>${esc(title)}</h1>${body}</main>${FOOTER}${script && `<script>${script}</script>`}</body></html>`,
  };
}

const TYPES: Record<ChannelType, { name: string; label: string; example: string; help: string; rejected: string }> = {
  discord: {
    name: "Discord",
    label: "Discord webhook URL",
    example: "https://discord.com/api/webhooks/…",
    help: "In Discord, open the channel settings, then Integrations, then Webhooks. Create one and copy its URL.",
    rejected: "That is not a Discord webhook URL. Copy it from Discord and paste it again.",
  },
  slack: {
    name: "Slack",
    label: "Slack webhook URL",
    example: "https://hooks.slack.com/services/…",
    help: "In your Slack app's settings, open Incoming Webhooks, add one for the channel and copy its URL.",
    rejected: "That is not a Slack webhook URL. Copy it from Slack and paste it again.",
  },
  webhook: {
    name: "Webhook",
    label: "Webhook URL",
    example: "https://",
    help: "Dalmatian sends each alert to this address as JSON.",
    rejected: "That address cannot receive alerts. Use a public https address.",
  },
};
export const rejectedUrl = (type: ChannelType) => TYPES[type].rejected;

export interface ChannelView {
  path: string;
  team: string;
  name: string;
  type: ChannelType;
}
const rows = (c: ChannelView) =>
  `<dl>${[
    ["Team", c.team],
    ["Channel", c.name],
    ["Type", TYPES[c.type].name],
  ]
    .map(([k, v]) => `<div class="row"><dt>${k}</dt><dd>${esc(v)}</dd></div>`)
    .join("")}</dl>`;

/** The field is always empty: a submitted URL is never sent back. */
export function formPage(c: ChannelView, error?: string): ApiResponse {
  const t = TYPES[c.type];
  const invalid = error ? ` aria-invalid="true" aria-describedby="error"` : "";
  return page(
    error ? 422 : 200,
    "Where should alerts go?",
    `<p>Paste the webhook URL here, not in the chat. Dalmatian stores it encrypted, and Claude never sees it.</p>
<form class="card" method="post" action="${esc(c.path)}">${rows(c)}<label for="url">${t.label}</label><input id="url" name="url" type="url" required autocomplete="off" spellcheck="false" placeholder="${t.example}"${invalid}>${error ? `<p class="error" id="error" role="alert">${esc(error)}</p>` : ""}<button>Connect channel</button></form>
<p>${t.help}</p>`,
  );
}

export const KEY_SHOWN_ONCE =
  "Its signing key was shown only once, when it was connected. If you did not save it, ask Claude for a link with another name and move your monitors to that channel.";

/** `signingKey` only right after the channel is added: a reload shows the page without it. */
export const connectedPage = (c: ChannelView, signingKey?: string) =>
  page(
    200,
    `${c.name} is connected`,
    `<div class="card">${rows(c)}</div>${signingKey ? `<p>Signing key, shown only once. Keep it with your receiver to check that a request came from Dalmatian. Do not paste it in the chat.</p><p><code>${esc(signingKey)}</code></p>` : c.type === "webhook" ? `<p>${KEY_SHOWN_ONCE}</p>` : ""}<p>Go back to the chat and tell Claude you are done. You can close this page.</p>`,
  );

export const expiredPage = () =>
  page(
    404,
    "This link no longer works",
    `<p>Links work once and expire after ${LINK_MINUTES} minutes. Ask Claude for a new one.</p>`,
  );

export const wrongAccountPage = (path: string) =>
  page(
    403,
    "This link belongs to another account",
    `<p>Sign in with the Dalmatian account you connected to Claude. Nothing was changed.</p><a class="button" href="${esc(path)}?account=other">Use another account</a><p>If it signs you in to the same account again, open the link in a private window.</p>`,
  );

export const signInFailedPage = (status: number, path?: string) =>
  page(
    status,
    "Sign-in did not finish",
    path
      ? `<p>Nothing was changed.</p><a class="button" href="${esc(path)}">Try again</a>`
      : "<p>Nothing was changed. Open the link from the chat again.</p>",
  );

export const failedPage = () =>
  page(
    500,
    "Something went wrong",
    "<p>Go back, wait a moment and try again. If it keeps failing, ask Claude for a new link.</p>",
  );

/**
 * Where Stripe Checkout (paid or left) and the Billing Portal send a person back (a static "return to your
 * terminal" page). One page for all three, so it claims no outcome: the CLI or Claude reports what Stripe recorded.
 */
export const billingReturnPage = () =>
  page(
    200,
    "Go back to your terminal",
    `<p>Stripe has sent you back to Dalmatian. Return to your terminal or to Claude: Dalmatian shows the result there once Stripe has recorded it.</p><p>You can close this page.</p>`,
  );

/**
 * Claude's install link for a connector outside its directory: it opens the form with the name and address filled in.
 * https://claude.com/docs/connectors/building/directory-vs-custom
 */
const installLink = (page: "customize" | "admin-settings", address: string) =>
  `https://claude.ai/${page}/connectors?modal=add-custom-connector&connectorName=${encodeURIComponent(CONNECTOR_NAME)}&connectorUrl=${encodeURIComponent(address)}`;

export const guidePage = (address: string) =>
  page(
    200,
    "Connect Dalmatian to Claude",
    `<p>Then ask for an alert in plain words. You do this once.</p>
<div class="card"><label for="address">Dalmatian address</label><input id="address" readonly value="${esc(address)}"><button type="button" id="copy">Copy address</button></div>
<p><b>On a Claude Team or Enterprise plan,</b> an Owner first adds it for everyone in ${external(installLink("admin-settings", address), "Organization settings")}, with the same name and address. After that, find ${CONNECTOR_NAME} in ${external("https://claude.ai/customize/connectors/yours", "your own connectors")} and start at step 3.</p>
<ol><li>Open ${external(installLink("customize", address), "Connectors in Claude")}. It opens in a new tab, with the name and address filled in. If they are not, choose <b>Add</b>, then <b>Add custom connector</b>, and paste the address.</li><li>Choose <b>Continue</b> if you see it, and keep the options marked Detected. Check that the name is <b>${CONNECTOR_NAME}</b>, or change it, then choose <b>Add</b>.</li><li>Choose <b>Connect</b> and sign in to Dalmatian.</li><li>Start a new chat. ${CONNECTOR_NAME} should already be on. To check, choose <b>+</b>, then <b>Plugins</b> if you see it, then <b>Connectors</b>.</li></ol>`,
    SCRIPT,
  );
