import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { OvhApiError, type OvhClient } from "../ovh-client.js";
import { apiPath, errorResult, READ_ONLY, textResult } from "./utils.js";

const domainParam = z.string().describe("Email domain (e.g. example.com), as listed by ovh_email_domain_list");
const WRITE = { readOnlyHint: false, openWorldHint: false } as const;

interface EmailAccount {
  accountName: string;
  email: string;
  description?: string;
  size: number;
  isBlocked: boolean;
  isInactive?: boolean;
  lastLogin?: string;
}

interface Redirection {
  id: string;
  from: string;
  to: string;
}

/** services.Service, as returned by the serviceInfos routes. */
export interface ServiceInfos {
  status?: string;
  creation?: string;
  expiration?: string;
  renew?: { automatic?: boolean; deleteAtExpiration?: boolean; period?: number | null } | null;
}

interface EmailDomainInfo {
  offer?: string;
  status?: string;
  isMXValid?: string;
  isSPFValid?: string;
  allowedAccountSize?: number[];
  migratedMXPlanServiceName?: string | null;
}

interface Dkim {
  status: string;
  activeSelector?: string | null;
  autoconfig?: boolean | null;
  selectors?: Array<{ selectorName: string; cname: string; status: string }> | null;
}

async function inBatches<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

/** Reads a list that the token may not be allowed to see; 403/404 become a note instead of failing the whole tool. */
async function optionalList(ovh: OvhClient, path: string): Promise<string[] | string> {
  try {
    return await ovh.get<string[]>(path);
  } catch (err) {
    if (err instanceof OvhApiError && (err.status === 403 || err.status === 404)) return `not readable (HTTP ${err.status})`;
    throw err;
  }
}

export function registerEmailTools(server: McpServer, ovh: OvhClient) {
  server.registerTool(
    "ovh_email_domain_list",
    { description: "List email offers: legacy email domains (MX Plan, /email/domain) and new MX Plan services (/email/mxplan)", annotations: READ_ONLY },
    async () => {
      try {
        const [domains, mxplans] = await Promise.all([ovh.get<string[]>("/email/domain"), optionalList(ovh, "/email/mxplan")]);
        const lines = ["# Email domains (/email/domain)", ...(domains.length ? domains.map((d) => `- ${d}`) : ["(none)"]), "", "# MX Plan services (/email/mxplan)"];
        if (typeof mxplans === "string") lines.push(mxplans);
        else lines.push(...(mxplans.length ? mxplans.map((s) => `- ${s}`) : ["(none)"]));
        return textResult(lines.join("\n"));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "ovh_email_domain_info",
    { description: "Email domain offer, status, MX/SPF diagnosis, usage against quotas, and service expiration/renewal", inputSchema: { domain: domainParam }, annotations: READ_ONLY },
    async ({ domain }) => {
      try {
        const [info, summary, quota, service] = await Promise.all([
          ovh.get<EmailDomainInfo>(apiPath`/email/domain/${domain}`),
          ovh.get<Record<string, number>>(apiPath`/email/domain/${domain}/summary`),
          ovh.get<Record<string, number>>(apiPath`/email/domain/${domain}/quota`),
          ovh.get<ServiceInfos>(apiPath`/email/domain/${domain}/serviceInfos`),
        ]);
        const renew = service.renew;
        const used = (k: string) => `${summary[k] ?? "?"} / ${quota[k] ?? "?"}`;
        const lines = [
          `# Email domain: ${domain}`,
          `- Offer: ${info.offer ?? "n/a"}`,
          `- Status: ${info.status ?? "n/a"}`,
          `- MX valid: ${info.isMXValid ?? "n/a"}`,
          `- SPF valid: ${info.isSPFValid ?? "n/a"}`,
          `- Allowed account sizes: ${info.allowedAccountSize?.map(mb).join(", ") ?? "n/a"}`,
          `- Migrated to MX Plan service: ${info.migratedMXPlanServiceName || "no"}`,
          "",
          "## Usage (used / quota)",
          `- Accounts: ${used("account")}`,
          `- Redirections: ${used("redirection")}`,
          `- Responders: ${used("responder")}`,
          `- Mailing lists: ${used("mailingList")}`,
          "",
          "## Service",
          `- State: ${service.status ?? "n/a"}`,
          `- Created: ${service.creation ?? "n/a"}`,
          `- Expiration: ${service.expiration ?? "n/a"}`,
          `- Automatic renewal: ${renew ? String(renew.automatic) : "n/a"}`,
          `- Delete at expiration: ${renew ? String(renew.deleteAtExpiration) : "n/a"}`,
        ];
        return textResult(lines.join("\n"));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "ovh_email_accounts",
    { description: "List mailboxes of an email domain with size, state and last login (never passwords)", inputSchema: { domain: domainParam }, annotations: READ_ONLY },
    async ({ domain }) => {
      try {
        const names = await ovh.get<string[]>(apiPath`/email/domain/${domain}/account`);
        if (!names.length) return textResult(`No mailbox on ${domain}.`);
        const accounts = await inBatches(names, 20, (n) => ovh.get<EmailAccount>(apiPath`/email/domain/${domain}/account/${n}`));
        const lines = [`# Mailboxes on ${domain} (${accounts.length})`, ""];
        for (const a of accounts) {
          const parts = [mb(a.size), `last login ${a.lastLogin ?? "never"}`];
          if (a.isBlocked) parts.push("BLOCKED");
          if (a.isInactive) parts.push("inactive");
          const description = a.description ? " (" + a.description + ")" : "";
          lines.push(`- **${a.email}**: ${parts.join(", ")}${description}`);
        }
        return textResult(lines.join("\n"));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "ovh_email_redirections",
    {
      description: "List email redirections (forwards) of an email domain, optionally filtered by source or destination",
      inputSchema: {
        domain: domainParam,
        fromAddress: z.string().optional().describe("Only redirections from this address"),
        toAddress: z.string().optional().describe("Only redirections to this address"),
      },
      annotations: READ_ONLY,
    },
    async ({ domain, fromAddress, toAddress }) => {
      try {
        const query: Record<string, string> = {};
        if (fromAddress) query.from = fromAddress;
        if (toAddress) query.to = toAddress;
        const ids = await ovh.get<string[]>(apiPath`/email/domain/${domain}/redirection`, query);
        if (!ids.length) return textResult(`No redirection on ${domain}.`);
        const redirections = await inBatches(ids, 20, (id) => ovh.get<Redirection>(apiPath`/email/domain/${domain}/redirection/${id}`));
        const lines = [`# Redirections on ${domain} (${redirections.length})`, ""];
        for (const r of redirections) lines.push(`- ${r.from} → ${r.to} (id: ${r.id})`);
        return textResult(lines.join("\n"));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "ovh_email_redirection_create",
    {
      description: "Create an email redirection (forward) on an email domain. Applied asynchronously by OVH: check with ovh_email_redirections",
      inputSchema: {
        domain: domainParam,
        fromAddress: z.email().describe("Address to redirect, on the domain (e.g. dmarc@example.com)"),
        toAddress: z.email().describe("Destination address"),
        localCopy: z.boolean().optional().default(false).describe("Also keep a copy in the mailbox of fromAddress (needs that mailbox to exist)"),
      },
      annotations: { ...WRITE, destructiveHint: false, idempotentHint: false },
    },
    async ({ domain, fromAddress, toAddress, localCopy }) => {
      try {
        const task = await ovh.post(apiPath`/email/domain/${domain}/redirection`, { from: fromAddress, to: toAddress, localCopy });
        return textResult(`Redirection ${fromAddress} → ${toAddress} requested.\n\`\`\`json\n${JSON.stringify(task, null, 2)}\n\`\`\``);
      } catch (err) {
        return errorResult(err, "ovh_email_redirections");
      }
    },
  );

  server.registerTool(
    "ovh_email_redirection_delete",
    {
      description: "Delete an email redirection by id (from ovh_email_redirections). Applied asynchronously by OVH",
      inputSchema: { domain: domainParam, id: z.string().describe("Redirection id") },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    async ({ domain, id }) => {
      try {
        const task = await ovh.del(apiPath`/email/domain/${domain}/redirection/${id}`);
        return textResult(`Deletion of redirection ${id} requested.\n\`\`\`json\n${JSON.stringify(task, null, 2)}\n\`\`\``);
      } catch (err) {
        return errorResult(err, "ovh_email_redirections");
      }
    },
  );

  server.registerTool(
    "ovh_email_dkim",
    { description: "DKIM status of an email domain: global status, active selector, and each selector's CNAME and DNS state", inputSchema: { domain: domainParam }, annotations: READ_ONLY },
    async ({ domain }) => {
      try {
        const d = await ovh.get<Dkim>(apiPath`/email/domain/${domain}/dkim`);
        const lines = [
          `# DKIM for ${domain}`,
          `- Status: ${d.status}`,
          `- Active selector: ${d.activeSelector ?? "none"}`,
          `- DNS autoconfig: ${d.autoconfig ?? "n/a"}`,
        ];
        for (const s of d.selectors ?? []) lines.push(`- Selector **${s.selectorName}** (${s.status}): CNAME → ${s.cname}`);
        return textResult(lines.join("\n"));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  for (const action of ["enable", "disable"] as const) {
    server.registerTool(
      `ovh_email_dkim_${action}`,
      {
        description: `${action === "enable" ? "Enable" : "Disable"} DKIM signing for an email domain. Asynchronous: check with ovh_email_dkim`,
        inputSchema: { domain: domainParam },
        annotations: { ...WRITE, destructiveHint: action === "disable", idempotentHint: true },
      },
      async ({ domain }) => {
        try {
          const task = await ovh.put(action === "enable" ? apiPath`/email/domain/${domain}/dkim/enable` : apiPath`/email/domain/${domain}/dkim/disable`);
          return textResult(`DKIM ${action} requested for ${domain}.\n\`\`\`json\n${JSON.stringify(task, null, 2)}\n\`\`\``);
        } catch (err) {
          return errorResult(err, "ovh_email_dkim");
        }
      },
    );
  }
}
