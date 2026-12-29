#!/usr/bin/env node
/**
 * The Target Project — central report server.
 *
 * Receives activity batches from Target instances and serves a React dashboard.
 * JWT auth guards /api/* (except /api/auth/*); ingest keeps its own token.
 */
import { createServer } from "node:http";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import {
	DUMMY_PASSWORD_HASH,
	authenticate,
	clearAuthCookie,
	hashToken,
	publicUser,
	randomTokenBytes,
	requireAuth,
	requirePermission,
	requireSuperuser,
	signInUser,
	userIsActive,
	verifyPassword,
	hashPassword,
	readToken,
	verifyJwt,
} from "./auth.mjs";
import {
	buildGoogleAuthUrl,
	clearOAuthStateCookie,
	createOAuthState,
	exchangeGoogleCode,
	fetchGoogleUserInfo,
	isGoogleOAuthConfigured,
	setOAuthStateCookie,
	verifyOAuthState,
} from "./google-oauth.mjs";
import { EVENT_TYPES, validate, validateSyncEventBatch } from "./blueprint.mjs";
import { INGEST_ENCODINGS, decodeIngestBatch } from "./ingest-encoding.mjs";
import { createActivityCache, normalizeQuery } from "./dashboard-cache.mjs";
import { createDashboardReader } from "./dashboard-reader.mjs";
import { createRetention, heartbeatRetentionDays } from "./retention.mjs";
import { parsePipeline } from "./pipeline-yaml.mjs";
import { estimate } from "./estimates.mjs";
import {
	DEFAULT_ADMIN_EMAIL,
	DEFAULT_ADMIN_PASSWORD,
	adminHasDefaultPassword,
	bumpTokenVersion,
	consumeResetToken,
	countAuthUsers,
	createAuthUser,
	createRole,
	defaultOrgDbPath,
	closeOrgDb,
	closeOrgDbByPath,
	retireOrgDbPath,
	unretireOrgDbPath,
	deleteAuthUser,
	deleteRole,
	findResetToken,
	activateAuthUserWithGoogle,
	getAuthUserByEmail,
	getAuthUserByGoogleSub,
	getAuthUserById,
	getAuthUserInviteMethods,
	getAuthUserPermissions,
	getFirstAdminUser,
	ADMIN_ROLE_ID,
	invalidateResetTokens,
	isPublishedRenderDeploy,
	insertResetToken,
	listAuthUsers,
	listRoles,
	open,
	publicUrl,
	recordLogin,
	setUserPassword,
	reassignAuthUserRole,
	sweepExpiredResets,
	touchInvitedAt,
	updateRole,
	bumpInstanceCount,
	eventExists,
	insertEvent,
	instanceOwnedByDevice,
	listInstances,
	listUsers,
	listWorkflowNames,
	listWorkflows,
	recentEvents,
	stats,
	upsertInstance,
	workflowDetail,
	workflowOwner,
	targetEventId,
	targetOwner,
	upsertClient,
	getClientByTokenHash,
	claimPendingCommands,
	ackCommand,
	insertSyncEvent,
	listSyncEvents,
	updateRemoteWorkflowLocalId,
	updateRemoteWorkflowContext,
	listClients,
	listOnlineClients,
	getClientById,
	listRemoteWorkflows,
	remoteQuotaWaits,
	effectiveRemoteStatus,
	listRemoteSteps,
	getRemoteWorkflowById,
	getRemoteWorkflowDetail,
	nextRemoteStepKey,
	getRunSelectedStepKeys,
	updateRemoteStepRunSelection,
	createRemoteWorkflow,
	setRemoteWorkflowSelections,
	mergeTcpSelections,
	mergeResourceSelections,
	validateRemoteTcpSelections,
	validateRemoteResourceSelections,
	updateRemoteWorkflowStatus,
	mirrorCommandToPlan,
	mirrorSyncEventToPlan,
	recordCommandOutcome,
	applyCommandAckToPlan,
	enqueueCommand,
	getCommandById,
	listRemoteResources,
	upsertRemoteResource,
	deleteRemoteResource,
	remoteResourceChannelId,
	mirrorResourceSyncEvent,
	listTemplates,
	getTemplate,
	createTemplate,
	updateTemplate,
	deleteTemplate,
	listTcps,
	getTcp,
	createTcp,
	updateTcp,
	deleteTcp,
	listResourceSets,
	getResourceSet,
	createPricingRule,
	deleteOtelConfig,
	enqueueOtelEvent,
	otelEnqueueGate,
	getOtelConfig,
	otelOutboxCounts,
	saveOtelConfig,
	estimateHistory,
	createResourceSet,
	deletePricingRule,
	getPricingRule,
	importPricingRules,
	listPricingRules,
	unpricedUsage,
	updatePricingRule,
	updateResourceSet,
	deleteResourceSet,
	catalogTemplateBundle,
	importTemplateBundle,
	TemplateBundleError,
	catalogTcpBundle,
	catalogResourceSetBundle,
	catalogPipelineBundle,
	createPipeline,
	deletePipeline,
	getPipeline,
	importPipelines,
	listPipelines,
	PipelineStoreError,
	updatePipeline,
	createDeviceLinkRequest,
	getDeviceLinkRequest,
	authenticateDeviceLinkRequest,
	decideDeviceLinkRequest,
	consumeDeviceLinkRequest,
	listLinkedDevices,
	listDeviceAudit,
	revokeLinkedDevice,
	authenticateDevice,
	rotateDeviceCredential,
	disconnectLinkedDevice,
	getDeviceDisconnectAuthentication,
	consumeDeviceRequestNonce,
	getPermissionCatalog,
	listSyncableCatalog,
	DEFAULT_ORG_ID,
	currentOrgDbPath,
	currentOrgId,
	currentOrganization,
	runWithOrg,
	backfillDefaultOrganization,
	migrateAllOrgDatabases,
	getJwtSecret,
	isMultiOrg,
	ensureIdentityCredentials,
	createSeries,
	getSeries,
	updateSeries,
	listSeriesByClient,
	listSeriesInstances,
	setRemoteWorkflowScheduleFields,
	applyScheduleInstanceCreated,
	mirrorScheduleSyncEvent,
	listScheduleNotices,
	normalizeNoteSource,
	normalizeMaxRecoveries,
} from "./db.mjs";
import {
	assertMultiOrgDeviceLinkingMode,
	controlDbPath,
	deleteOrganizationCascade,
	listActiveMembershipsByEmail,
	setOrganizationStatus,
	writePlatformAudit,
	bumpSuperuserTokenVersion,
	ensurePendingSuperuser,
	getControlLinkRequest,
	getDeviceDirectory,
	getIdentityByEmail,
	getMembership,
	getOrganization,
	getOrganizationBySlug,
	createOrganization,
	getSuperuserByEmail,
	getSuperuserById,
	getTokenDirectory,
	getUserDirectoryByOrgUser,
	listMembershipsByEmail,
	listOrganizations,
	membershipOrgSummaries,
	recordSuperuserLogin,
	setSuperuserPassword,
	upsertIdentity,
	upsertTokenDirectory,
	deleteTokenDirectory,
	deleteTokenDirectoryForSubject,
	upsertUserDirectory,
} from "./control-plane.mjs";
import { initMailer, isDeliveringTransport, mailTransportName, sendMail } from "./mailer.mjs";
import { inviteMail, resetMail, withToken } from "./mail-templates.mjs";
import { isLoopbackHost } from "./boot-guards.mjs";
import { sendOtlp } from "./otel-client.mjs";
import { OTEL_EXPORT_KINDS, createOtelWorker } from "./otel-worker.mjs";
import { allowPrivateEndpoints, noRedirectFetch, validateOtelEndpoint } from "./otel-endpoint.mjs";
import { buildTestPayloads } from "./otel-test-payload.mjs";
import { initDevKey, secretsAvailable } from "./secrets.mjs";
import { effortProblem } from "./efforts.mjs";
import { STANDALONE_FIELDS, standaloneSettingsToWire } from "./standalone.mjs";
import { renderLandingPage } from "./landing/page.mjs";
import { chooseLanguage } from "./landing/lang.mjs";
import { handleAccessRequest } from "./landing/access-request.mjs";
import {
	LANDING_ASSET_PREFIX,
	isAppEntryQuery,
	landingAssetFile,
	landingAssetType,
	landingEnabled,
} from "./landing/server-routes.mjs";

const PORT = Number.parseInt(process.env.PORT ?? "8900", 10);
const HOST = process.env.HOST ?? "127.0.0.1";
const INGEST_TOKEN = process.env.TARGET_INGEST_TOKEN ?? "";
const AUTH_DISABLED = process.env.TARGET_AUTH_DISABLED === "1";
const DEVICE_LINKING_MODE = process.env.TARGET_DEVICE_LINKING_MODE ?? "legacy";
const PUBLIC_DIR = fileURLToPath(new URL("./public/dist", import.meta.url));
const LANDING_ASSETS_DIR = fileURLToPath(new URL("./landing/assets", import.meta.url));
const UI_DIR = fileURLToPath(new URL("./ui", import.meta.url));
const UI_SOURCES = ["src", "index.html", "vite.config.ts", "package.json"];
const SKIP_STALE_CHECK = Boolean(process.env.TARGET_SKIP_UI_STALE_CHECK);
const MAX_BODY_BYTES = 5 * 1024 * 1024;

open(process.env.TARGET_SERVER_DB ?? "./target-server.db");

function log(msg) {
	console.log(`[target-server] ${msg}`);
}

async function assertBootGuards() {
	if (isLoopbackHost(HOST)) return;
	if (AUTH_DISABLED) {
		throw new Error("TARGET_AUTH_DISABLED=1 is refused on a non-loopback bind — the dashboard would be public");
	}
	if (!process.env.TARGET_PUBLIC_URL && !process.env.RENDER_EXTERNAL_URL) {
		throw new Error("TARGET_PUBLIC_URL is required when HOST is not loopback — emailed links would point at the internal bind");
	}
	const allowFileMail =
		process.env.TARGET_ALLOW_FILE_MAIL === "1" ||
		isPublishedRenderDeploy();
	if (!isDeliveringTransport() && !allowFileMail) {
		throw new Error("TARGET_SMTP_URL is required when HOST is not loopback — invitations would never be delivered (override with TARGET_ALLOW_FILE_MAIL=1)");
	}
	if (!isDeliveringTransport() && allowFileMail) {
		log("WARNING: mail uses file outbox — set TARGET_SMTP_URL for delivered invitations on this host");
	}
	if (await adminHasDefaultPassword()) {
		throw new Error(
			"admin@admin.com still has the published default password — set TARGET_SEED_ADMIN_PASSWORD before first boot on a public bind",
		);
	}
	if (!process.env.TARGET_AUTH_SECRET) {
		log("WARNING: TARGET_AUTH_SECRET is not set — sessions depend on the DB-persisted secret");
	}
	if (!INGEST_TOKEN) {
		log("WARNING: TARGET_INGEST_TOKEN is not set — anyone who can reach the port can POST /ingest");
	}
}

function sendRedirect(res, location, extraHeaders = {}) {
	res.writeHead(302, { location, "cache-control": "no-store", ...extraHeaders });
	res.end();
}

const SELECT_COOKIE = "target_org_select";
const SELECT_TTL_SEC = 15 * 60;

function cookieSecureFlag() {
	if (process.env.TARGET_AUTH_SECURE_COOKIE === "0") return false;
	if (process.env.TARGET_AUTH_SECURE_COOKIE === "1") return true;
	const pub = process.env.TARGET_PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL ?? "";
	return pub.startsWith("https://");
}

function selectCookieHeader(raw, maxAge = SELECT_TTL_SEC) {
	const flags = ["HttpOnly", "SameSite=Strict", "Path=/", `Max-Age=${maxAge}`];
	if (cookieSecureFlag()) flags.push("Secure");
	return `${SELECT_COOKIE}=${encodeURIComponent(raw)}; ${flags.join("; ")}`;
}

function setSelectCookie(res, raw) {
	res.setHeader("Set-Cookie", selectCookieHeader(raw));
}

function clearSelectCookie(res) {
	const flags = ["HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=0"];
	if (cookieSecureFlag()) flags.push("Secure");
	const clearing = `${SELECT_COOKIE}=; ${flags.join("; ")}`;
	const existing = res.getHeader("Set-Cookie");
	if (!existing) res.setHeader("Set-Cookie", clearing);
	else res.setHeader("Set-Cookie", [...(Array.isArray(existing) ? existing : [existing]), clearing]);
}

function readSelectCookie(req) {
	const cookie = req.headers.cookie ?? "";
	for (const part of cookie.split(";")) {
		const [k, ...rest] = part.trim().split("=");
		if (k === SELECT_COOKIE) return decodeURIComponent(rest.join("="));
	}
	return null;
}

function issueSelectOrgToken(email) {
	deleteTokenDirectoryForSubject(null, email, "select_org");
	const raw = randomTokenBytes().toString("hex");
	const expiresAt = new Date(Date.now() + SELECT_TTL_SEC * 1000).toISOString();
	upsertTokenDirectory({ tokenHash: hashToken(raw), orgId: null, subjectId: email, kind: "select_org", expiresAt });
	return { raw, organizations: membershipOrgSummaries(email) };
}

function consumeSelectOrgToken(raw) {
	if (!raw) return null;
	const dir = getTokenDirectory(hashToken(raw));
	if (!dir || dir.kind !== "select_org" || dir.expiresAt < new Date().toISOString()) return null;
	return dir;
}

async function completeOrgSignIn(email, orgId, res) {
	const membership = getMembership(email, orgId);
	const org = membership ? getOrganization(orgId) : null;
	if (!membership || !org) {
		const err = new Error("forbidden");
		err.code = "not_member";
		throw err;
	}
	if (org.status === "disabled") {
		const err = new Error("organization is disabled");
		err.code = "org_disabled";
		throw err;
	}
	return runWithOrg(orgId, async () => {
		const user = getAuthUserByEmail(email);
		if (!user || !userIsActive(user)) {
			const err = new Error("forbidden");
			err.code = "not_member";
			throw err;
		}
		recordLogin(user.id);
		signInUser(user, res);
		clearSelectCookie(res);
		return userResponse(user);
	});
}

function authOrigin() {
	return publicUrl({ host: HOST, port: PORT }).replace(/\/$/, "");
}

function loginRedirect(query) {
	const params = new URLSearchParams(query);
	const q = params.toString();
	return q ? `${authOrigin()}/login?${q}` : `${authOrigin()}/login`;
}

/** Response cache for the GET activity endpoints; see dashboard-cache.mjs. */
const activityCache = createActivityCache();
/**
 * Runs the dashboard's activity reads in a worker thread (dashboard-reader.mjs), so a
 * slow query never holds the event loop. Started at boot; the first log line of the
 * reader says it is ready. The test hooks are on only when the test environment asks.
 */
export const dashboardReader = createDashboardReader({
	log,
	allowTestHooks: process.env.TARGET_DASHBOARD_READER_TEST_HOOKS === "1",
});

/** Data retention: old plan snapshots and heartbeats, swept at boot and hourly once the server listens. */
const retention = createRetention({ log, days: heartbeatRetentionDays() });

/** The run function for one dashboard read: `op` through the reader for the current org. */
function activityRead(op, args, toPayload = (value) => value) {
	return async () => {
		const { value, reader } = await dashboardReader.read(op, currentOrgDbPath(), args);
		return { status: 200, payload: toPayload(value), reader };
	};
}

/**
 * Answers a GET activity endpoint through the response cache. `run()` returns
 * `{ status, payload }` and runs only on a miss. A 200 is cacheable and carries
 * `Cache-Control: private, no-cache` and a weak ETag; any other status is sent
 * uncached. The access scope was already checked by the caller, so a 401/403
 * never reaches the cache.
 */
async function serveActivity(req, res, url, scope, run) {
	let served;
	try {
		served = await activityCache.serve({
			orgId: currentOrgId(),
			scope: scope.ownerUserId == null ? "all" : `own:${scope.ownerUserId}`,
			path: url.pathname,
			query: normalizeQuery(url.searchParams),
			ifNoneMatch: req.headers["if-none-match"] ?? null,
			run,
		});
	} catch (err) {
		// A reader failure (timeout, crashed or recycled worker) answers its own status, uncached.
		if (!err?.statusCode) throw err;
		return sendJson(res, err.statusCode, { error: err.code ?? "unavailable" }, { "x-target-reader": "worker" });
	}
	const reader = served.reader ?? "main";
	if (served.status === 304) {
		res.writeHead(304, { etag: served.etag, "cache-control": "private, no-cache", "x-target-cache": served.source, "x-target-reader": reader });
		return res.end();
	}
	if (served.status === 200) {
		res.writeHead(200, {
			"content-type": "application/json; charset=utf-8",
			etag: served.etag,
			"cache-control": "private, no-cache",
			"x-target-cache": served.source,
			"x-target-reader": reader,
		});
		return res.end(served.body);
	}
	res.writeHead(served.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-target-cache": served.source, "x-target-reader": reader });
	res.end(served.body);
}

function sendJson(res, status, body, extraHeaders = {}) {
	const payload = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extraHeaders });
	res.end(payload);
}

async function requireCapability(req, res, permission) {
	// The explicit loopback-only development escape hatch preserves its existing
	// behaviour; deployed servers always evaluate the DB-backed guard.
	if (AUTH_DISABLED) return { id: "auth-disabled", permissions: ["*"] };
	return requirePermission(req, res, permission);
}

async function requireAnyCapability(req, res, permissions) {
	if (AUTH_DISABLED) return { id: "auth-disabled", permissions: ["*"] };
	const user = await requireAuth(req, res);
	if (!user) return null;
	if (!permissions.some((permission) => user.permissions.includes(permission))) {
		sendJson(res, 403, { error: "forbidden", permission: permissions[0] });
		return null;
	}
	return user;
}

/**
 * Activity dashboard scope: `activity.read` sees every hub; `activity.read.own`
 * is pinned to the caller's account. Both together still mean "all". Auth
 * disabled (loopback-only) is unrestricted. Missing both is 403.
 */
async function requireActivityScope(req, res) {
	if (AUTH_DISABLED) return { user: { id: "auth-disabled", permissions: ["*"] }, ownerUserId: null };
	const user = await requireAuth(req, res);
	if (!user) return null;
	if (user.permissions.includes("activity.read")) return { user, ownerUserId: null };
	if (user.permissions.includes("activity.read.own")) return { user, ownerUserId: user.id };
	sendJson(res, 403, { error: "forbidden", permission: "activity.read.own" });
	return null;
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on("data", (c) => {
			size += c.length;
			if (size > MAX_BODY_BYTES) {
				reject(Object.assign(new Error("payload too large"), { statusCode: 413 }));
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

async function readJson(req, res) {
	if (req._jsonInvalid) {
		sendJson(res, 400, { error: "invalid JSON" });
		return null;
	}
	if (req._jsonParsed) return req._jsonBody;
	const ct = req.headers["content-type"] ?? "";
	if (!ct.includes("application/json")) {
		sendJson(res, 415, { error: "content-type must be application/json" });
		return null;
	}
	let raw;
	try {
		raw = await readBody(req);
	} catch (err) {
		sendJson(res, err.statusCode ?? 400, { error: err.message });
		return null;
	}
	try {
		const parsed = JSON.parse(raw || "{}");
		req._jsonParsed = true;
		req._jsonBody = parsed;
		return parsed;
	} catch {
		sendJson(res, 400, { error: "invalid JSON" });
		return null;
	}
}

/** Parse JSON without sending a response, caching the body for a later `readJson`. */
async function peekJson(req) {
	if (req._jsonInvalid) return null;
	if (req._jsonParsed) return req._jsonBody;
	const ct = req.headers["content-type"] ?? "";
	if (!ct.includes("application/json")) return undefined;
	let raw;
	try {
		raw = await readBody(req);
	} catch {
		return undefined;
	}
	try {
		const parsed = JSON.parse(raw || "{}");
		req._jsonParsed = true;
		req._jsonBody = parsed;
		return parsed;
	} catch {
		req._jsonParsed = true;
		req._jsonBody = null;
		req._jsonInvalid = true;
		return null;
	}
}

const rateBuckets = new Map();

function clientIp(req) {
	if (process.env.TARGET_TRUST_PROXY === "1") {
		const xff = req.headers["x-forwarded-for"];
		if (typeof xff === "string" && xff) return xff.split(",").pop().trim();
	}
	return req.socket.remoteAddress ?? "unknown";
}

function checkRateLimit(req, route) {
	const key = `${clientIp(req)}:${route}`;
	const now = Date.now();
	const windowMs = 15 * 60 * 1000;
	const max = 10;
	let bucket = rateBuckets.get(key);
	if (!bucket || now > bucket.resetAt) {
		bucket = { count: 0, resetAt: now + windowMs };
		rateBuckets.set(key, bucket);
	}
	bucket.count++;
	if (bucket.count > max) return { limited: true, retryAfter: Math.ceil((bucket.resetAt - now) / 1000) };
	return { limited: false };
}

function rateLimited(res, retryAfter) {
	sendJson(res, 429, { error: "too_many_requests" }, { "retry-after": String(retryAfter) });
}

function ingestWorkflowOwnerAllows(existing, incomingOwner) {
	if (!existing.exists) return true;
	if (existing.ownerUserId === incomingOwner) return true;
	if (existing.ownerUserId == null && incomingOwner != null) return true;
	return false;
}

/**
 * Target events carry no workflow_id, so they get their own owner check
 * (docs/targets.md, "Ownership"). A Target owned by an account takes events only from
 * that account. An unowned one takes them from the instance that first reported it,
 * or from a linked hub, which takes it over (its own hub, now linked, as for
 * workflows); after that it is owned.
 */
function ingestTargetOwnerAllows(existing, incomingOwner, instanceId) {
	if (!existing.exists) return true;
	if (existing.ownerUserId != null) return existing.ownerUserId === incomingOwner;
	return incomingOwner != null || existing.instanceId === instanceId;
}

/** Who a Target belongs to once an event the check allowed is stored. */
function targetOwnerAfter(existing, incomingOwner, instanceId) {
	if (existing.ownerUserId != null) return existing;
	if (incomingOwner != null) return { exists: true, ownerUserId: incomingOwner, instanceId: null };
	return existing.exists ? existing : { exists: true, ownerUserId: null, instanceId };
}

async function handleIngest(req, res) {
	const device = authenticatedDevice(req);
	if ((DEVICE_LINKING_MODE === "required" || isMultiOrg()) && !device) return sendJson(res, 401, { error: "device_link_required" });
	if (device && !device.scopes.includes("ingest:write")) return sendJson(res, 403, { error: "scope_forbidden" });
	if (INGEST_TOKEN) {
		const auth = req.headers.authorization ?? "";
		if (!device && auth !== `Bearer ${INGEST_TOKEN}`) return sendJson(res, 401, { error: "unauthorized" });
	}

	let raw;
	try {
		raw = await readBody(req);
	} catch (err) {
		return sendJson(res, err.statusCode ?? 400, { error: err.message });
	}

	let batch;
	try {
		batch = JSON.parse(raw);
	} catch {
		return sendJson(res, 400, { error: "invalid JSON" });
	}
	// Hubs that saw `ingest_encodings` in server_capabilities send the events
	// gzip+base64-encoded so the edge WAF cannot block transcripts (ingest-encoding.mjs).
	const decoded = decodeIngestBatch(batch);
	if (!decoded.ok) return sendJson(res, 400, { error: decoded.error });
	batch = decoded.batch;
	if (!batch || typeof batch.instance_id !== "string" || !Array.isArray(batch.events)) {
		return sendJson(res, 422, { error: "missing instance_id or events[]" });
	}
	if (device && batch.instance_id !== device.id) {
		return sendJson(res, 403, { error: "device_identity_mismatch" });
	}
	if (!device && instanceOwnedByDevice(batch.instance_id)) {
		log(`ingest rejected instance_owned_by_device ${batch.instance_id.slice(0, 8)}`);
		return sendJson(res, 403, { error: "instance_owned_by_device" });
	}

	const now = new Date().toISOString();
	upsertInstance(batch, now, device);

	// One single-row read per batch. Null (the common case) means no outbox work at all.
	let otelEnabledAt = null;
	try {
		otelEnabledAt = otelEnqueueGate();
	} catch (err) {
		log(`otel: enqueue gate failed: ${err?.code ?? err?.name ?? "error"}`);
	}

	const incomingOwner = device?.ownerUserId ?? null;
	const batchOwners = new Map();
	const batchTargetOwners = new Map();
	const accepted = [];
	const rejected = [];
	let added = 0;
	for (const event of batch.events) {
		if (!event || typeof event.id !== "string" || typeof event.kind !== "string") {
			rejected.push({ id: event?.id ?? null, reason: "schema", detail: "event needs a string id and kind" });
			continue;
		}
		if (!eventExists(event.id) && typeof event.workflow_id === "string" && event.workflow_id) {
			const existing = batchOwners.get(event.workflow_id) ?? workflowOwner(event.workflow_id);
			if (!ingestWorkflowOwnerAllows(existing, incomingOwner)) {
				rejected.push({
					id: event.id,
					reason: "workflow_owner_mismatch",
					detail: "workflow_id belongs to a different owner",
				});
				log(`ingest rejected ${event.id}: workflow_owner_mismatch (${event.workflow_id})`);
				continue;
			}
		}
		// Checked for duplicates too: a re-sent target.removed deletes snapshots again.
		const targetId = targetEventId(event);
		const targetOwnerBefore = targetId ? (batchTargetOwners.get(targetId) ?? targetOwner(targetId)) : null;
		if (targetId && !ingestTargetOwnerAllows(targetOwnerBefore, incomingOwner, batch.instance_id)) {
			rejected.push({ id: event.id, reason: "target_owner_mismatch", detail: "target_id belongs to a different owner" });
			log(`ingest rejected ${event.id}: target_owner_mismatch (${targetId.slice(0, 8)})`);
			continue;
		}
		const result = insertEvent(batch.instance_id, batch.version, event, now, device);
		if (targetId) batchTargetOwners.set(targetId, result === "inserted" ? targetOwnerAfter(targetOwnerBefore, incomingOwner, batch.instance_id) : targetOwnerBefore);
		if (result === "rejected") {
			rejected.push({ id: event?.id ?? null, reason: "schema", detail: "event needs a string id and kind" });
		} else {
			accepted.push(event.id);
			if (result === "inserted") {
				added++;
				// Never allowed to fail or alter the ingest response; only events received since the exporter was enabled.
				if (otelEnabledAt && now >= otelEnabledAt && OTEL_EXPORT_KINDS.has(event.kind)) {
					try {
						enqueueOtelEvent(event.id, event.kind, now);
					} catch (err) {
						log(`otel: enqueue failed for ${event.id}: ${err?.code ?? err?.name ?? "error"}`);
					}
				}
				if (typeof event.workflow_id === "string" && event.workflow_id && !batchOwners.has(event.workflow_id)) {
					const stored = workflowOwner(event.workflow_id);
					batchOwners.set(event.workflow_id, stored.exists ? stored : { exists: true, ownerUserId: incomingOwner });
				}
			}
		}
	}
	bumpInstanceCount(batch.instance_id, added);
	log(`ingest from ${batch.instance_id.slice(0, 8)} v${batch.version}: +${added} new (${accepted.length} acked, ${rejected.length} rejected)`);
	return sendJson(res, 200, { accepted, rejected });
}

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 200;

function pageParams(url) {
	const asInt = (name, fallback) => {
		const n = Number.parseInt(url.searchParams.get(name) ?? "", 10);
		return Number.isFinite(n) ? n : fallback;
	};
	return {
		limit: Math.min(MAX_PAGE_SIZE, Math.max(1, asInt("limit", DEFAULT_PAGE_SIZE))),
		offset: Math.max(0, asInt("offset", 0)),
	};
}

const STATIC_TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".jsx": "text/babel; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".map": "application/json",
	".svg": "image/svg+xml",
};

function dashboardIsBuilt() {
	return existsSync(path.join(PUBLIC_DIR, "index.html"));
}

function newestMtime(target) {
	const pending = [target];
	let newest = 0;
	while (pending.length > 0) {
		const current = pending.pop();
		let info;
		try {
			info = statSync(current);
		} catch {
			continue;
		}
		if (info.isDirectory()) {
			for (const entry of readdirSync(current)) pending.push(path.join(current, entry));
		} else if (info.mtimeMs > newest) {
			newest = info.mtimeMs;
		}
	}
	return newest;
}

const STALE_MEMO_MS = 2000;
let staleMemo = { checkedAt: 0, stale: false };

function dashboardIsStale() {
	if (SKIP_STALE_CHECK) return false;
	const now = Date.now();
	if (now - staleMemo.checkedAt < STALE_MEMO_MS) return staleMemo.stale;
	const builtAt = newestMtime(path.join(PUBLIC_DIR, "index.html"));
	const sourceAt = Math.max(...UI_SOURCES.map((rel) => newestMtime(path.join(UI_DIR, rel))));
	staleMemo = { checkedAt: now, stale: builtAt > 0 && sourceAt > builtAt };
	return staleMemo.stale;
}

function sendUiNotice(res, { title, lead, commands }) {
	res.writeHead(503, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
	res.end(
		`<!doctype html><meta charset=utf-8><title>${title}</title>` +
			'<body style="font:16px/1.6 system-ui;margin:3rem auto;max-width:40rem;padding:0 1rem">' +
			`<h1>${title}</h1><p>${lead}</p>` +
			`<pre style="background:#f4f4f5;padding:1rem;border-radius:6px">${commands}</pre>` +
			"<p>Then reload this page.</p>" +
			"<p><small>The JSON API requires a signed-in session.</small></p>",
	);
}

async function serveStatic(res, urlPath, extraHeaders = {}) {
	const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
	const filePath = path.resolve(PUBLIC_DIR, rel);
	if (!filePath.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: "forbidden" });
	if (!dashboardIsBuilt()) {
		sendUiNotice(res, {
			title: "Dashboard not built",
			lead: "The API is running — only the UI bundle is missing. Build it once:",
			commands: "npm run ui:install",
		});
		return;
	}
	if (dashboardIsStale()) {
		sendUiNotice(res, {
			title: "Dashboard out of date",
			lead: "public/dist was built before the current ui/ sources. Rebuild it:",
			commands: "npm run build",
		});
		return;
	}

	const tryPath = async (target) => {
		try {
			const buf = await readFile(target);
			const ext = path.extname(target).toLowerCase();
			res.writeHead(200, { "content-type": STATIC_TYPES[ext] ?? "application/octet-stream", ...extraHeaders });
			res.end(buf);
			return true;
		} catch {
			return false;
		}
	};

	if (await tryPath(filePath)) return;

	const noExt = !path.extname(urlPath);
	const notAsset = !urlPath.startsWith("/assets/");
	if (noExt && notAsset) {
		const indexPath = path.join(PUBLIC_DIR, "index.html");
		if (await tryPath(indexPath)) return;
	}
	sendJson(res, 404, { error: "not found" });
}

/** Whether the public page is on; the environment and the public URL are read on each request. */
function landingOn() {
	return landingEnabled({ env: process.env, publicUrl: () => publicUrl({ host: HOST, port: PORT }).replace(/\/$/, "") });
}

/**
 * The session of a request to `/`: the user GET /api/auth/me would answer for, or null.
 * Writes no error: an expired, broken, revoked or orphaned cookie is simply no session.
 */
async function landingSession(req, res) {
	const token = readToken(req);
	if (!token) return null;
	const payload = verifyJwt(token, getJwtSecret());
	if (!payload || typeof payload.sub !== "string") return null;
	const orgId = payload.su !== true && typeof payload.org === "string" && payload.org ? payload.org : DEFAULT_ORG_ID;
	if (orgId !== DEFAULT_ORG_ID) {
		const org = getOrganization(orgId);
		if (!org || org.status === "disabled") return null;
	}
	try {
		return await runWithOrg(orgId, () => authenticate(req, res));
	} catch {
		return null;
	}
}

/** `/` with the page on: the dashboard for a session or an auth entry query, else the page. Never cacheable. */
async function serveLandingRoot(req, res, url) {
	const noStore = { "cache-control": "no-store" };
	if (isAppEntryQuery(url.searchParams) || (await landingSession(req, res))) return serveStatic(res, "/", noStore);
	const lang = chooseLanguage({
		query: url.searchParams.get("lang"),
		cookieHeader: req.headers.cookie,
		acceptLanguage: req.headers["accept-language"],
	});
	res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...noStore });
	res.end(renderLandingPage({ lang, baseUrl: publicUrl({ host: HOST, port: PORT }).replace(/\/$/, "") }));
}

/** A file of the public page (landing/assets). Public: no session and no organization. */
async function serveLandingAsset(res, urlPath) {
	const file = landingAssetFile(LANDING_ASSETS_DIR, urlPath);
	const type = file ? landingAssetType(file) : null;
	if (!file || !type) return sendJson(res, 404, { error: "not found" });
	try {
		const body = await readFile(file);
		res.writeHead(200, {
			"content-type": type,
			"cache-control": "public, max-age=3600",
			"x-content-type-options": "nosniff",
		});
		res.end(body);
	} catch {
		sendJson(res, 404, { error: "not found" });
	}
}

async function userResponse(user) {
	if (user.superuser) {
		return {
			user: { id: user.id, email: user.email, superuser: true, permissions: [], organizations: [] },
			catalog: getPermissionCatalog(),
		};
	}
	const usesDefaultPassword =
		user.email === DEFAULT_ADMIN_EMAIL && (await adminHasDefaultPassword());
	const orgRow = getOrganization(currentOrgId());
	const org = orgRow ? { id: orgRow.id, slug: orgRow.slug, name: orgRow.name } : null;
	return {
		user: {
			...publicUser(user),
			usesDefaultPassword,
			org,
			organizations: membershipOrgSummaries(user.email),
		},
		catalog: getPermissionCatalog(),
	};
}

/** Hub UI config from the device owner's current DB role. Not a grant; not device scopes. */
function ownerGrantedCatalog(permissions) {
	const allowed = new Set(permissions);
	return {
		groups: getPermissionCatalog()
			.groups.map((group) => ({
				id: group.id,
				scope: group.scope,
				label: group.label,
				description: group.description,
				permissions: group.permissions.filter((entry) => allowed.has(entry.id)),
			}))
			.filter((group) => group.permissions.length > 0),
	};
}

function ownerConnectionPayload(ownerUserId) {
	if (!ownerUserId) return null;
	const owner = getAuthUserById(ownerUserId);
	if (!owner) return null;
	const permissions = getAuthUserPermissions(owner);
	return {
		id: owner.id,
		permissions,
		catalog: getPermissionCatalog(),
		granted: ownerGrantedCatalog(permissions),
	};
}

/** Defaults match dashboard invite form (see docs/invite-activation-methods.md). */
function resolveInviteActivationForCreate(activation) {
	if (activation === undefined) {
		const googleConfigured = isGoogleOAuthConfigured();
		return { inviteAllowPassword: true, inviteAllowGoogle: googleConfigured };
	}
	return {
		inviteAllowPassword: activation.password === true,
		inviteAllowGoogle: activation.google === true,
	};
}

async function issueInvite(user, { organizationName } = {}) {
	sweepExpiredResets();
	invalidateResetTokens(user.id, "invite");
	const { allowPassword, allowGoogle } = getAuthUserInviteMethods(user);
	const origin = publicUrl({ host: HOST, port: PORT }).replace(/\/$/, "");
	const loginUrl = `${origin}/login`;
	const orgName = organizationName ?? getOrganization(currentOrgId())?.name;

	let raw = null;
	let expiresAt = null;
	if (allowPassword) {
		raw = randomTokenBytes().toString("hex");
		const tokenHash = hashToken(raw);
		expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
		insertResetToken({ tokenHash, userId: user.id, kind: "invite", expiresAt });
	}
	touchInvitedAt(user.id);

	const setupUrl = raw ? `${origin}/setup?token=${raw}` : undefined;
	let mailBody = inviteMail({
		publicUrl: origin,
		email: user.email,
		allowPassword,
		allowGoogle,
		setupUrl: allowPassword ? setupUrl : undefined,
		loginUrl: allowGoogle ? loginUrl : undefined,
		organizationName: orgName,
	});
	if (raw) mailBody = withToken(mailBody, raw);

	let mail;
	try {
		mail = await sendMail({ to: user.email, ...mailBody });
	} catch (err) {
		mail = { sent: false, transport: mailTransportName(), error: String(err?.message ?? err) };
	}

	const invite = {};
	if (setupUrl) {
		invite.setupUrl = setupUrl;
		invite.url = setupUrl;
		invite.expiresAt = expiresAt;
	}
	if (allowGoogle) invite.loginUrl = loginUrl;
	return { invite, mail };
}

/** Issue a password-reset token for `user`. `deliver: "email"` sends mail; `"link"` skips mail and returns the URL. */
async function issueReset(user, { deliver = "email" } = {}) {
	sweepExpiredResets();
	invalidateResetTokens(user.id, "reset");
	const raw = randomTokenBytes().toString("hex");
	const tokenHash = hashToken(raw);
	const expiresAt = new Date(Date.now() + 3600 * 1000).toISOString();
	insertResetToken({ tokenHash, userId: user.id, kind: "reset", expiresAt });
	const origin = publicUrl({ host: HOST, port: PORT }).replace(/\/$/, "");
	const resetUrl = `${origin}/reset?token=${raw}`;
	const reset = { resetUrl, expiresAt };

	let mail;
	if (deliver === "email") {
		const body = withToken(resetMail({ publicUrl: origin, email: user.email }), raw);
		try {
			mail = await sendMail({ to: user.email, ...body });
		} catch (err) {
			mail = { sent: false, transport: mailTransportName(), error: String(err?.message ?? err) };
			log(`reset mail failed for ${user.email}: ${String(err?.message ?? err)}`);
		}
	}
	return { reset, mail };
}

async function issueSuperuserToken(su, { kind, ttlMs, logLabel }) {
	deleteTokenDirectoryForSubject(null, su.id, kind);
	const raw = randomTokenBytes().toString("hex");
	const tokenHash = hashToken(raw);
	const expiresAt = new Date(Date.now() + ttlMs).toISOString();
	upsertTokenDirectory({ tokenHash, orgId: null, subjectId: su.id, kind, expiresAt });
	const origin = publicUrl({ host: HOST, port: PORT }).replace(/\/$/, "");
	const path = kind === "invite" ? "/setup" : "/reset";
	const url = `${origin}${path}?token=${raw}`;
	const body =
		kind === "invite"
			? withToken(
					inviteMail({
						publicUrl: origin,
						email: su.email,
						allowPassword: true,
						allowGoogle: false,
						setupUrl: url,
					}),
					raw,
				)
			: withToken(resetMail({ publicUrl: origin, email: su.email }), raw);
	let mail;
	try {
		mail = await sendMail({ to: su.email, ...body });
	} catch (err) {
		mail = { sent: false, transport: mailTransportName(), error: String(err?.message ?? err) };
		log(`${logLabel} mail failed for ${su.email}: ${String(err?.message ?? err)}`);
	}
	log(`${logLabel}: ${url}`);
	if (mail?.path) log(`${logLabel} mail: ${mail.path}`);
	return { raw, url, expiresAt, mail };
}

async function bootstrapSuperuserFromEnv() {
	const email = String(process.env.TARGET_SUPERUSER_EMAIL ?? "").trim();
	if (!email) return;
	const su = ensurePendingSuperuser(email);
	if (!su) return;
	if (su.passwordHash) {
		log(`superuser ${su.email} already activated`);
		return;
	}
	await issueSuperuserToken(su, { kind: "invite", ttlMs: 7 * 24 * 3600 * 1000, logLabel: "superuser setup" });
}

async function handleAuthRoute(req, res, pathname, url) {
	const pubOpts = { host: HOST, port: PORT };

	if (req.method === "GET" && pathname === "/api/auth/providers") {
		return sendJson(res, 200, { google: isGoogleOAuthConfigured() });
	}

	if (req.method === "GET" && pathname === "/api/auth/google") {
		if (!isGoogleOAuthConfigured()) return sendJson(res, 404, { error: "google_oauth_disabled" });
		const state = createOAuthState();
		setOAuthStateCookie(res, state);
		return sendRedirect(res, buildGoogleAuthUrl(state, pubOpts));
	}

	if (req.method === "GET" && pathname === "/api/auth/google/callback") {
		if (!isGoogleOAuthConfigured()) return sendRedirect(res, loginRedirect({ auth_error: "oauth_failed" }));
		const oauthError = url.searchParams.get("error");
		if (oauthError) {
			clearOAuthStateCookie(res);
			const code = oauthError === "access_denied" ? "oauth_denied" : "oauth_failed";
			return sendRedirect(res, loginRedirect({ auth_error: code }));
		}
		const code = url.searchParams.get("code");
		const state = url.searchParams.get("state") ?? "";
		if (!code || !verifyOAuthState(req, state)) {
			clearOAuthStateCookie(res);
			return sendRedirect(res, loginRedirect({ auth_error: "oauth_failed" }));
		}
		clearOAuthStateCookie(res);
		let profile;
		try {
			const tokens = await exchangeGoogleCode(code, pubOpts);
			profile = await fetchGoogleUserInfo(tokens.access_token);
		} catch (err) {
			log(`google oauth callback failed: ${String(err?.message ?? err)}`);
			return sendRedirect(res, loginRedirect({ auth_error: "oauth_failed" }));
		}

		const memberships = listMembershipsByEmail(profile.email);
		if (memberships.length === 0) return sendRedirect(res, loginRedirect({ auth_error: "not_invited" }));
		const ident = getIdentityByEmail(profile.email);
		if (ident?.googleSub && ident.googleSub !== profile.sub) {
			return sendRedirect(res, loginRedirect({ auth_error: "oauth_failed" }));
		}
		upsertIdentity({ email: profile.email, googleSub: profile.sub });
		for (const m of memberships) {
			const failed = runWithOrg(m.orgId, () => {
				const byEmail = getAuthUserByEmail(profile.email);
				if (!byEmail) return "not_invited";
				const bySub = getAuthUserByGoogleSub(profile.sub);
				if (bySub && bySub.id !== byEmail.id) return "oauth_failed";
				if (byEmail.googleSub && byEmail.googleSub !== profile.sub) return "oauth_failed";
				if (!byEmail.googleSub) activateAuthUserWithGoogle(byEmail.id, profile.sub);
				return null;
			});
			if (failed) return sendRedirect(res, loginRedirect({ auth_error: failed }));
		}
		const activeMemberships = listActiveMembershipsByEmail(profile.email);
		if (activeMemberships.length === 0) return sendRedirect(res, loginRedirect({ auth_error: "org_disabled" }));
		if (activeMemberships.length === 1) {
			return runWithOrg(activeMemberships[0].orgId, () => {
				const active = getAuthUserByEmail(profile.email);
				recordLogin(active.id);
				signInUser(active, res);
				// The return lands on the sign-in route, which the dashboard app serves to everyone: the browser
				// sent the new session with the response, and a navigation from Google does not carry a SameSite=Strict
				// cookie to "/", where the public page would be shown to a signed-in user.
				return sendRedirect(res, `${authOrigin()}/login`);
			});
		}
		const issued = issueSelectOrgToken(profile.email);
		return sendRedirect(res, `${authOrigin()}/login?choose_org=1`, {
			"set-cookie": selectCookieHeader(issued.raw),
		});
	}

	if (req.method === "POST" && pathname === "/api/auth/login") {
		const lim = checkRateLimit(req, "login");
		if (lim.limited) return rateLimited(res, lim.retryAfter);
		const body = await readJson(req, res);
		if (!body) return;
		const v = validate("auth.login", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		const su = getSuperuserByEmail(v.value.email);
		if (su) {
			const stored = su.passwordHash ?? DUMMY_PASSWORD_HASH;
			const ok = await verifyPassword(v.value.password, stored);
			if (!su.passwordHash || !ok) return sendJson(res, 401, { error: "invalid_credentials" });
			recordSuperuserLogin(su.id);
			const fresh = getSuperuserById(su.id);
			signInUser(fresh, res);
			return sendJson(res, 200, await userResponse(fresh));
		}
		const ident = ensureIdentityCredentials(v.value.email);
		const stored = ident?.passwordHash ?? DUMMY_PASSWORD_HASH;
		const ok = await verifyPassword(v.value.password, stored);
		if (!ident?.passwordHash || !ok) return sendJson(res, 401, { error: "invalid_credentials" });
		const memberships = listMembershipsByEmail(ident.email);
		if (memberships.length === 0) return sendJson(res, 401, { error: "invalid_credentials" });
		const activeMemberships = listActiveMembershipsByEmail(ident.email);
		if (activeMemberships.length === 0) return sendJson(res, 403, { error: "org_disabled" });
		if (activeMemberships.length === 1) {
			const payload = await completeOrgSignIn(ident.email, activeMemberships[0].orgId, res);
			return sendJson(res, 200, payload);
		}
		const issued = issueSelectOrgToken(ident.email);
		return sendJson(res, 200, { selectOrg: true, selectToken: issued.raw, organizations: issued.organizations });
	}

	if (req.method === "GET" && pathname === "/api/auth/org-choices") {
		const raw = url.searchParams.get("token") || readSelectCookie(req);
		const dir = consumeSelectOrgToken(raw);
		if (!dir) return sendJson(res, 401, { error: "unauthorized" });
		return sendJson(res, 200, { organizations: membershipOrgSummaries(dir.subjectId) });
	}

	if (req.method === "POST" && pathname === "/api/auth/select-org") {
		const lim = checkRateLimit(req, "login");
		if (lim.limited) return rateLimited(res, lim.retryAfter);
		const body = await readJson(req, res);
		if (!body) return;
		const v = validate("auth.selectOrg", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		const raw = v.value.token || readSelectCookie(req);
		const dir = consumeSelectOrgToken(raw);
		let email = dir?.subjectId ?? null;
		if (!email) {
			const sessionUser = await authenticate(req, res);
			if (!sessionUser || sessionUser.superuser) return sendJson(res, 401, { error: "unauthorized" });
			email = sessionUser.email;
		}
		try {
			const payload = await completeOrgSignIn(email, v.value.org_id, res);
			if (raw) deleteTokenDirectory(hashToken(raw));
			return sendJson(res, 200, payload);
		} catch (err) {
			if (err.code === "not_member") return sendJson(res, 403, { error: "forbidden" });
			if (err.code === "org_disabled") return sendJson(res, 403, { error: "org_disabled" });
			throw err;
		}
	}

	if (req.method === "POST" && pathname === "/api/auth/logout") {
		const user = await requireAuth(req, res);
		if (!user) return;
		if (user.superuser) bumpSuperuserTokenVersion(user.id);
		else bumpTokenVersion(user.id);
		clearAuthCookie(res);
		clearSelectCookie(res);
		res.writeHead(204);
		return res.end();
	}

	if (req.method === "GET" && pathname === "/api/auth/me") {
		const user = await authenticate(req, res);
		if (!user) return sendJson(res, 401, { error: "unauthorized" });
		return sendJson(res, 200, await userResponse(user));
	}

	if (req.method === "POST" && pathname === "/api/auth/forgot-password") {
		const lim = checkRateLimit(req, "forgot");
		if (lim.limited) return rateLimited(res, lim.retryAfter);
		const body = await readJson(req, res);
		if (!body) return;
		const v = validate("auth.forgot", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		const su = getSuperuserByEmail(v.value.email);
		if (su?.passwordHash) {
			await issueSuperuserToken(su, { kind: "reset", ttlMs: 3600 * 1000, logLabel: "superuser reset" });
			return sendJson(res, 202, { ok: true });
		}
		const ident = ensureIdentityCredentials(v.value.email);
		if (ident?.passwordHash) {
			const memberships = listActiveMembershipsByEmail(ident.email);
			if (memberships[0]) {
				await runWithOrg(memberships[0].orgId, async () => {
					const user = getAuthUserByEmail(ident.email);
					if (user?.passwordHash) await issueReset(user, { deliver: "email" });
				});
			}
		}
		return sendJson(res, 202, { ok: true });
	}

	// Authenticated session: request reset link for the logged-in user (email or copy link).
	if (req.method === "POST" && pathname === "/api/auth/password-reset") {
		const lim = checkRateLimit(req, "forgot");
		if (lim.limited) return rateLimited(res, lim.retryAfter);
		const user = await requireAuth(req, res);
		if (!user) return;
		if (user.superuser) {
			if (!user.passwordHash) return sendJson(res, 409, { error: "no_password" });
			const body = await readJson(req, res);
			if (!body) return;
			const v = validate("auth.passwordReset", body);
			if (!v.ok) return sendJson(res, 422, { errors: v.errors });
			const issued = await issueSuperuserToken(user, { kind: "reset", ttlMs: 3600 * 1000, logLabel: "superuser reset" });
			if (v.value.deliver === "link") return sendJson(res, 200, { reset: { resetUrl: issued.url, expiresAt: issued.expiresAt } });
			return sendJson(res, 200, { ok: true, mail: issued.mail });
		}
		if (!user.passwordHash) return sendJson(res, 409, { error: "no_password" });
		const body = await readJson(req, res);
		if (!body) return;
		const v = validate("auth.passwordReset", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		const { reset, mail } = await issueReset(user, { deliver: v.value.deliver });
		if (v.value.deliver === "link") return sendJson(res, 200, { reset: { resetUrl: reset.resetUrl, expiresAt: reset.expiresAt } });
		return sendJson(res, 200, { ok: true, mail });
	}

	if (req.method === "POST" && pathname === "/api/auth/setup") {
		const lim = checkRateLimit(req, "setup");
		if (lim.limited) return rateLimited(res, lim.retryAfter);
		const body = await readJson(req, res);
		if (!body) return;
		const v = validate("auth.setup", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		sweepExpiredResets();
		const tokenHash = hashToken(v.value.token);
		const now = new Date().toISOString();
		const dir = getTokenDirectory(tokenHash);
		if (dir && dir.orgId == null) {
			if (dir.kind !== "invite" || dir.expiresAt < now) return sendJson(res, 400, { error: "invalid_or_expired" });
			const su = getSuperuserById(dir.subjectId);
			if (!su) return sendJson(res, 400, { error: "invalid_or_expired" });
			if (su.passwordHash) return sendJson(res, 409, { error: "already_activated" });
			deleteTokenDirectory(tokenHash);
			const pw = await hashPassword(v.value.password);
			setSuperuserPassword(su.id, pw);
			const fresh = bumpSuperuserTokenVersion(su.id);
			recordSuperuserLogin(fresh.id);
			signInUser(fresh, res);
			return sendJson(res, 200, await userResponse(fresh));
		}
		const row = findResetToken(tokenHash);
		if (!row || row.kind !== "invite" || row.usedAt || row.expiresAt < now) {
			return sendJson(res, 400, { error: "invalid_or_expired" });
		}
		const user = getAuthUserById(row.userId);
		if (!user) return sendJson(res, 400, { error: "invalid_or_expired" });
		if (userIsActive(user)) return sendJson(res, 409, { error: "already_activated" });
		if (!consumeResetToken(row.tokenHash)) return sendJson(res, 400, { error: "invalid_or_expired" });
		const pw = await hashPassword(v.value.password);
		setUserPassword(user.id, pw);
		bumpTokenVersion(user.id);
		const fresh = getAuthUserById(user.id);
		recordLogin(fresh.id);
		signInUser(fresh, res);
		return sendJson(res, 200, await userResponse(fresh));
	}

	if (req.method === "POST" && pathname === "/api/auth/reset-password") {
		const lim = checkRateLimit(req, "reset");
		if (lim.limited) return rateLimited(res, lim.retryAfter);
		const body = await readJson(req, res);
		if (!body) return;
		const v = validate("auth.reset", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		sweepExpiredResets();
		const tokenHash = hashToken(v.value.token);
		const now = new Date().toISOString();
		const dir = getTokenDirectory(tokenHash);
		if (dir && dir.orgId == null) {
			if (dir.kind !== "reset" || dir.expiresAt < now) return sendJson(res, 400, { error: "invalid_or_expired" });
			const su = getSuperuserById(dir.subjectId);
			if (!su?.passwordHash) return sendJson(res, 400, { error: "invalid_or_expired" });
			deleteTokenDirectory(tokenHash);
			const pw = await hashPassword(v.value.password);
			setSuperuserPassword(su.id, pw);
			const fresh = bumpSuperuserTokenVersion(su.id);
			recordSuperuserLogin(fresh.id);
			signInUser(fresh, res);
			return sendJson(res, 200, await userResponse(fresh));
		}
		const row = findResetToken(tokenHash);
		if (!row || row.kind !== "reset" || row.usedAt || row.expiresAt < now) {
			return sendJson(res, 400, { error: "invalid_or_expired" });
		}
		const user = getAuthUserById(row.userId);
		if (!user?.passwordHash) return sendJson(res, 400, { error: "invalid_or_expired" });
		if (!consumeResetToken(row.tokenHash)) return sendJson(res, 400, { error: "invalid_or_expired" });
		const pw = await hashPassword(v.value.password);
		setUserPassword(user.id, pw);
		const fresh = bumpTokenVersion(user.id);
		recordLogin(fresh.id);
		signInUser(fresh, res);
		return sendJson(res, 200, await userResponse(fresh));
	}

	if (req.method === "GET" && pathname === "/api/auth/users") {
		const user = await requirePermission(req, res, "users.read");
		if (!user) return;
		const users = listAuthUsers().map((u) => publicUser(u));
		return sendJson(res, 200, { users });
	}

	if (req.method === "POST" && pathname === "/api/auth/users") {
		const actor = await requirePermission(req, res, "users.manage");
		if (!actor) return;
		const body = await readJson(req, res);
		if (!body) return;
		const v = validate("user.create", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		const local = getAuthUserByEmail(v.value.email);
		if (local) {
			try {
				upsertUserDirectory({ email: local.email, orgId: currentOrgId() ?? DEFAULT_ORG_ID, userId: local.id });
			} catch (err) {
				if (err.code !== "email_taken") throw err;
			}
			return sendJson(res, 409, { errors: [{ field: "email", code: "email_taken", message: "Email is already in use" }] });
		}
		const inviteMethods = resolveInviteActivationForCreate(v.value.activation);
		if (inviteMethods.inviteAllowGoogle && !isGoogleOAuthConfigured()) {
			return sendJson(res, 422, {
				errors: [
					{
						field: "activation.google",
						code: "google_oauth_disabled",
						message: "Google sign-in is not configured on this server",
					},
				],
			});
		}
		let created;
		try {
			created = createAuthUser({
				email: v.value.email,
				createdBy: actor.id,
				roleId: v.value.role_id,
				inviteAllowPassword: inviteMethods.inviteAllowPassword,
				inviteAllowGoogle: inviteMethods.inviteAllowGoogle,
			});
		} catch (err) {
			if (err.code === "role_not_found") {
				return sendJson(res, 422, { errors: [{ field: "role_id", code: "role_not_found", message: "Role does not exist" }] });
			}
			if (err.code === "email_taken") {
				return sendJson(res, 409, { errors: [{ field: "email", code: "email_taken", message: "Email is already in use" }] });
			}
			throw err;
		}
		const { invite, mail } = await issueInvite(created);
		return sendJson(res, 201, { user: publicUser(created), invite, mail });
	}

	if (req.method === "GET" && pathname === "/api/auth/roles") {
		const actor = await requirePermission(req, res, "users.manage");
		if (!actor) return;
		return sendJson(res, 200, { roles: listRoles(), catalog: getPermissionCatalog() });
	}

	if (req.method === "POST" && pathname === "/api/auth/roles") {
		const actor = await requirePermission(req, res, "users.manage");
		if (!actor) return;
		const body = await readJson(req, res);
		if (!body) return;
		const v = validate("role.create", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		try {
			return sendJson(res, 201, { role: createRole({ ...v.value, actorUserId: actor.id }) });
		} catch (err) {
			if (err.code === "invalid_permission") return sendJson(res, 422, { error: err.code });
			if (err.code === "invalid_role_name") return sendJson(res, 422, { error: err.code });
			if (String(err.message).includes("UNIQUE")) return sendJson(res, 409, { error: "role_name_taken" });
			throw err;
		}
	}

	const roleMatch = pathname.match(/^\/api\/auth\/roles\/([A-Za-z0-9-]+)$/);
	if (req.method === "PATCH" && roleMatch) {
		const actor = await requirePermission(req, res, "users.manage");
		if (!actor) return;
		const body = await readJson(req, res);
		if (!body) return;
		const v = validate("role.update", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		try {
			return sendJson(res, 200, { role: updateRole(roleMatch[1], { ...v.value, actorUserId: actor.id }) });
		} catch (err) {
			if (err.code === "role_not_found") return sendJson(res, 404, { error: err.code });
			if (err.code === "system_role_protected") return sendJson(res, 409, { error: err.code });
			if (["invalid_permission", "invalid_role_name"].includes(err.code)) return sendJson(res, 422, { error: err.code });
			if (String(err.message).includes("UNIQUE")) return sendJson(res, 409, { error: "role_name_taken" });
			throw err;
		}
	}

	if (req.method === "DELETE" && roleMatch) {
		const actor = await requirePermission(req, res, "users.manage");
		if (!actor) return;
		try {
			deleteRole(roleMatch[1], { actorUserId: actor.id });
			res.writeHead(204);
			return res.end();
		} catch (err) {
			if (["role_not_found", "system_role_protected", "role_assigned"].includes(err.code)) {
				return sendJson(res, err.code === "role_not_found" ? 404 : 409, { error: err.code });
			}
			throw err;
		}
	}

	const inviteMatch = pathname.match(/^\/api\/auth\/users\/([A-Za-z0-9-]+)\/invite$/);
	if (req.method === "POST" && inviteMatch) {
		const actor = await requirePermission(req, res, "users.manage");
		if (!actor) return;
		const target = getAuthUserById(inviteMatch[1]);
		if (!target) return sendJson(res, 404, { error: "not_found" });
		if (userIsActive(target)) return sendJson(res, 409, { error: "already_activated" });
		const { invite, mail } = await issueInvite(target);
		return sendJson(res, 200, { invite, mail });
	}

	const userMatch = pathname.match(/^\/api\/auth\/users\/([A-Za-z0-9-]+)$/);
	if (req.method === "PATCH" && userMatch) {
		const actor = await requirePermission(req, res, "users.manage");
		if (!actor) return;
		const targetId = userMatch[1];
		if (targetId === actor.id) return sendJson(res, 409, { error: "self_role_change" });
		const body = await readJson(req, res);
		if (!body) return;
		const v = validate("user.role", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		try {
			const user = reassignAuthUserRole({ userId: targetId, roleId: v.value.role_id, actorUserId: actor.id });
			return sendJson(res, 200, { user: publicUser(user) });
		} catch (err) {
			if (err.code === "user_not_found" || err.code === "role_not_found") return sendJson(res, 404, { error: err.code });
			if (err.code === "last_administrator") return sendJson(res, 409, { error: err.code });
			throw err;
		}
	}

	const deleteMatch = pathname.match(/^\/api\/auth\/users\/([A-Za-z0-9-]+)$/);
	if (req.method === "DELETE" && deleteMatch) {
		const actor = await requirePermission(req, res, "users.manage");
		if (!actor) return;
		const targetId = deleteMatch[1];
		const target = getAuthUserById(targetId);
		if (!target) return sendJson(res, 404, { error: "not_found" });
		if (countAuthUsers() <= 1) return sendJson(res, 409, { error: "last_user" });
		if (targetId === actor.id) return sendJson(res, 409, { error: "self_delete" });
		try {
			bumpTokenVersion(targetId);
			deleteAuthUser(targetId);
		} catch (err) {
			if (err.code === "last_administrator") return sendJson(res, 409, { error: err.code });
			throw err;
		}
		res.writeHead(204);
		return res.end();
	}

	return false;
}

function platformError(code, message) {
	const err = new Error(message);
	err.code = code;
	return err;
}

function orgDbPathForSlug(slug) {
	return path.join(path.dirname(path.resolve(defaultOrgDbPath())), `org-${slug}.db`);
}

function removeSqliteFiles(dbPath) {
	closeOrgDbByPath(dbPath);
	for (const suffix of ["", "-wal", "-shm"]) {
		try {
			unlinkSync(`${dbPath}${suffix}`);
		} catch (err) {
			if (err.code !== "ENOENT") throw err;
		}
	}
}

function archiveTimestamp(date = new Date()) {
	return date.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
}

function moveFile(from, to) {
	try {
		renameSync(from, to);
	} catch (err) {
		if (err.code !== "EXDEV") throw err;
		copyFileSync(from, to);
		unlinkSync(from);
	}
}

/**
 * Move `org-<slug>.db` plus `-wal` / `-shm` into `<dir of TARGET_SERVER_DB>/deleted-orgs/`
 * as `org-<slug>-<UTC stamp>.db[-wal|-shm]`. Missing sidecars are skipped. Never the
 * default org DB or control.db. Returns the archived paths.
 */
function archiveOrgDbFiles(dbPath, slug) {
	const source = path.resolve(dbPath);
	const protectedPaths = new Set([path.resolve(defaultOrgDbPath()), path.resolve(controlDbPath())]);
	if (protectedPaths.has(source)) throw platformError("protected_db_path", `refusing to archive ${source}`);
	const archiveDir = path.join(path.dirname(path.resolve(defaultOrgDbPath())), "deleted-orgs");
	mkdirSync(archiveDir, { recursive: true });
	let base = `org-${slug}-${archiveTimestamp()}`;
	for (let n = 1; existsSync(path.join(archiveDir, `${base}.db`)); n += 1) {
		base = `org-${slug}-${archiveTimestamp()}-${n}`;
	}
	const archivedTo = [];
	for (const suffix of ["", "-wal", "-shm"]) {
		const from = `${source}${suffix}`;
		if (!existsSync(from)) continue;
		const to = path.join(archiveDir, `${base}.db${suffix}`);
		moveFile(from, to);
		archivedTo.push(to);
	}
	return archivedTo;
}

function platformOrgDto(org) {
	return runWithOrg(org.id, () => {
		const admin = getFirstAdminUser();
		return {
			id: org.id,
			slug: org.slug,
			name: org.name,
			status: org.status,
			createdAt: org.createdAt,
			userCount: countAuthUsers(),
			deviceCount: listLinkedDevices().length,
			adminEmail: admin?.email ?? null,
			adminStatus: admin ? (userIsActive(admin) ? "active" : "pending") : null,
		};
	});
}

/** `platformOrgDto`, or zero counts when the org DB cannot be opened. */
function platformOrgSummary(org) {
	try {
		return platformOrgDto(org);
	} catch (err) {
		log(`platform org summary failed for ${org.id}: ${String(err?.message ?? err)}`);
		return {
			id: org.id,
			slug: org.slug,
			name: org.name,
			status: org.status,
			createdAt: org.createdAt,
			userCount: 0,
			deviceCount: 0,
			adminEmail: null,
			adminStatus: null,
		};
	}
}

/**
 * Cascade the control-plane rows away, retire and close the org DB so nothing can
 * re-create it, then archive its files. Synchronous end to end: no request can
 * interleave between the directory delete and the archive.
 */
function deletePlatformOrganization(org, actorId) {
	const { userCount, deviceCount } = platformOrgSummary(org);
	const cascade = deleteOrganizationCascade(org.id);
	if (!cascade) throw platformError("not_found", "organization vanished during delete");
	retireOrgDbPath(org.dbPath);
	closeOrgDb(org.id);
	closeOrgDbByPath(org.dbPath);
	const archivedTo = archiveOrgDbFiles(org.dbPath, org.slug);
	const deleted = { id: org.id, slug: org.slug, name: org.name, userCount, deviceCount, archivedTo };
	writePlatformAudit({ actor: actorId, action: "organization.deleted", detail: deleted });
	log(`organization ${org.slug} (${org.id}) deleted; files archived: ${archivedTo.join(", ") || "none"}`);
	return deleted;
}

async function provisionOrganization({ name, slug, adminEmail, inviteMethods, actorId }) {
	if (getOrganizationBySlug(slug)) throw platformError("slug_taken", "slug is already in use");
	if (getSuperuserByEmail(adminEmail)) {
		throw platformError("email_taken", "email is already in use");
	}
	const id = randomUUID();
	const dbPath = orgDbPathForSlug(slug);
	unretireOrgDbPath(dbPath);
	if (existsSync(dbPath) || existsSync(`${dbPath}-wal`)) removeSqliteFiles(dbPath);
	let created;
	let issued;
	try {
		({ created, issued } = await runWithOrg(
			id,
			async () => {
				open();
				const user = createAuthUser({
					email: adminEmail,
					createdBy: actorId,
					roleId: ADMIN_ROLE_ID,
					inviteAllowPassword: inviteMethods.inviteAllowPassword,
					inviteAllowGoogle: inviteMethods.inviteAllowGoogle,
				});
				const mail = userIsActive(user)
					? { invite: {}, mail: { sent: false } }
					: await issueInvite(user, { organizationName: name });
				return { created: user, issued: mail };
			},
			{ dbPath },
		));
		closeOrgDb(id);
		let org;
		try {
			org = createOrganization({ id, slug, name, dbPath, createdBy: actorId });
		} catch (err) {
			if (/UNIQUE/.test(String(err.message))) throw platformError("slug_taken", "slug is already in use");
			throw err;
		}
		runWithOrg(id, () => open());
		return {
			org: platformOrgDto(org),
			admin: publicUser(created),
			invite: issued.invite,
			mail: issued.mail,
		};
	} catch (err) {
		if (!getOrganization(id)) {
			closeOrgDb(id);
			removeSqliteFiles(dbPath);
		}
		throw err;
	}
}

async function handlePlatformRoute(req, res, pathname) {
	if (!pathname.startsWith("/api/platform/")) return false;
	const actor = await requireSuperuser(req, res);
	if (!actor) return true;

	if (req.method === "GET" && (pathname === "/api/platform/orgs" || pathname === "/api/platform/organizations")) {
		const orgs = [];
		for (const org of listOrganizations()) orgs.push(platformOrgSummary(org));
		return sendJson(res, 200, { orgs });
	}

	if (req.method === "POST" && pathname === "/api/platform/orgs") {
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("platform.org.create", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		const inviteMethods = resolveInviteActivationForCreate(v.value.activation);
		if (inviteMethods.inviteAllowGoogle && !isGoogleOAuthConfigured()) {
			return sendJson(res, 422, {
				errors: [
					{
						field: "activation.google",
						code: "google_oauth_disabled",
						message: "Google sign-in is not configured on this server",
					},
				],
			});
		}
		try {
			const created = await provisionOrganization({
				name: v.value.name,
				slug: v.value.slug,
				adminEmail: v.value.admin_email,
				inviteMethods,
				actorId: actor.id,
			});
			return sendJson(res, 201, created);
		} catch (err) {
			if (err.code === "slug_taken") {
				return sendJson(res, 409, { errors: [{ field: "slug", code: "slug_taken", message: "Slug is already in use" }] });
			}
			if (err.code === "email_taken") {
				return sendJson(res, 409, {
					errors: [{ field: "admin_email", code: "email_taken", message: "Email is already in use" }],
				});
			}
			throw err;
		}
	}

	const orgMatch = pathname.match(/^\/api\/platform\/orgs\/([^/]+)$/);
	if (orgMatch && (req.method === "PATCH" || req.method === "DELETE")) {
		const org = getOrganization(orgMatch[1]);
		if (!org) return sendJson(res, 404, { error: "not_found" });
		if (org.id === DEFAULT_ORG_ID) return sendJson(res, 409, { error: "default_org_protected" });
		// A bodyless DELETE/PATCH is a missing field (422), not a wrong media type.
		const body = req.headers["content-type"] ? await readJson(req, res) : {};
		if (!body) return true;
		if (req.method === "PATCH") {
			const v = validate("platform.org.status", body);
			if (!v.ok) return sendJson(res, 422, { errors: v.errors });
			const result = setOrganizationStatus(org.id, v.value.status, { actor: actor.id });
			if (!result) return sendJson(res, 404, { error: "not_found" });
			return sendJson(res, 200, { org: platformOrgSummary(result.org) });
		}
		const v = validate("platform.org.delete", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		if (v.value.confirm_slug !== org.slug) {
			return sendJson(res, 422, {
				errors: [
					{ field: "confirm_slug", code: "confirm_slug_mismatch", message: "must match the organization slug" },
				],
			});
		}
		return sendJson(res, 200, { deleted: deletePlatformOrganization(org, actor.id) });
	}

	const adminInvite = pathname.match(/^\/api\/platform\/orgs\/([^/]+)\/admin-invite$/);
	if (req.method === "POST" && adminInvite) {
		const org = getOrganization(adminInvite[1]);
		if (!org) return sendJson(res, 404, { error: "not_found" });
		return runWithOrg(org.id, async () => {
			const admin = getFirstAdminUser();
			if (!admin) return sendJson(res, 404, { error: "not_found" });
			if (userIsActive(admin)) return sendJson(res, 409, { error: "already_activated" });
			const { invite, mail } = await issueInvite(admin, { organizationName: org.name });
			return sendJson(res, 200, { admin: publicUser(admin), invite, mail });
		});
	}

	return sendJson(res, 404, { error: "not_found" });
}

function syncCommandToApi(cmd) {
	return {
		id: cmd.id,
		type: cmd.type,
		remote_id: cmd.remoteId,
		sequence: cmd.sequence,
		payload: cmd.payload,
		status: cmd.status,
		created_at: cmd.createdAt,
		// The hub's outcome once it acked: its result, or its error (null until then).
		result: cmd.result ?? null,
		error: cmd.error ?? null,
	};
}

function normalizeClientRunners(raw) {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter((r) => r && typeof r.id === "string")
		.map((r) => ({
			id: r.id,
			installed: r.installed === true,
		}));
}

function syncClientToApi(client) {
	const caps = client.capabilities ?? null;
	return {
		id: client.id,
		name: client.name,
		status: client.status,
		availability: caps?.availability ?? null,
		capabilities: caps
			? {
					commands: Array.isArray(caps.commands) ? caps.commands : [],
					version: typeof caps.version === "string" ? caps.version : null,
					instance_id: typeof caps.instance_id === "string" ? caps.instance_id : null,
					runners: normalizeClientRunners(caps.runners),
					resources: caps.resources ?? null,
					step_kinds: Array.isArray(caps.step_kinds) ? caps.step_kinds : [],
				}
			: null,
		last_seen_at: client.lastSeenAt,
		created_at: client.createdAt,
	};
}

function validateClientAgent(client, agent) {
	if (!agent) return null;
	const runners = normalizeClientRunners(client.capabilities?.runners);
	if (!runners.length) return null;
	const match = runners.find((r) => r.id === agent);
	if (!match) {
		return {
			field: "agent",
			code: "unknown_runner",
			message: `Client has not reported runner “${agent}”`,
		};
	}
	if (!match.installed) {
		return {
			field: "agent",
			code: "runner_not_installed",
			message: `Runner “${agent}” is not installed on the client`,
		};
	}
	return null;
}

const RESOURCE_DOMAINS = {
	templates: {
		capability: "templates",
		command: "template",
		permissions: {
			create: "client.templates.create",
			edit: "client.templates.edit",
			delete: "client.templates.delete",
			import: "client.templates.import",
			export: "client.templates.export",
		},
	},
	"tcp-tools": {
		capability: "tcp_tools",
		command: "tcp-tool",
		permissions: {
			create: "client.tcp-tools.create",
			edit: "client.tcp-tools.edit",
			delete: "client.tcp-tools.delete",
			import: "client.tcp-tools.import",
			export: "client.tcp-tools.export",
		},
	},
	"resource-sets": {
		capability: "resource_sets",
		command: "resource-set",
		permissions: {
			create: "client.rci.create",
			edit: "client.rci.edit",
			delete: "client.rci.delete",
			import: "client.rci.import",
			export: "client.rci.export",
		},
	},
	// Pipelines (docs/pipelines.md). `pipeline.upsert`/`pipeline.delete` are not
	// hub commands, so the commands check refuses writes; a hub reports its copies
	// by events, mirrored into remote_resources, as TCP tools are.
	pipelines: {
		capability: "pipelines",
		command: "pipeline",
		permissions: {
			create: "client.pipelines.create",
			edit: "client.pipelines.edit",
			delete: "client.pipelines.delete",
			import: "client.pipelines.import",
			export: "client.pipelines.export",
		},
	},
};

const EXECUTE_STEP_COMMANDS = new Set(["step.run", "step.abort", "step.continue"]);

function resourceDomainInfo(pathDomain) {
	return RESOURCE_DOMAINS[pathDomain] ?? null;
}

function resourcePermissionForMethod(info, method) {
	if (method === "POST") return info.permissions.create;
	if (method === "PATCH") return info.permissions.edit;
	if (method === "DELETE") return info.permissions.delete;
	return null;
}

function workflowCommandPermission(type) {
	if (type === "step.add") return "client.workflows.steps.add";
	if (type === "step.edit") return "client.workflows.steps.edit";
	if (RUN_WORKFLOW_COMMANDS.has(type) || EXECUTE_STEP_COMMANDS.has(type)) return "client.workflows.execute";
	// Recheck a quota wait now: the same permission as resuming the run it holds (contract row S8).
	if (type === "workflow.quota_recheck") return "client.workflows.execute";
	return "client.workflows.manage";
}

function clientSupportsResourceDomain(client, info) {
	const resources = client.capabilities?.resources;
	return resources?.version === 2 && resources?.[info.capability] === true;
}

/**
 * True when the hub advertises the `pipelines` capability (`resources.pipelines`
 * under sync/v2). A hub that does not runs no pipelines, so it must never be
 * sent one, nor a template or step that uses one: a command step sent to an
 * older hub would be read as an agent step.
 */
function clientSupportsPipelines(client) {
	return clientSupportsResourceDomain(client, { capability: "pipelines" });
}

/**
 * True when the hub runs standalone steps (`capabilities.step_kinds`). A hub from
 * before them lists no kinds at all, and would run one as an agent step of the
 * main conversation, so it must never be sent one.
 */
function clientSupportsStandaloneSteps(client) {
	const kinds = client?.capabilities?.step_kinds;
	return Array.isArray(kinds) && kinds.includes("standalone");
}

function clientSupportsResourceCommand(client, info, type) {
	const commands = client.capabilities?.commands;
	return clientSupportsResourceDomain(client, info) && Array.isArray(commands) && commands.includes(type);
}

function publicResourceBundleItem(resource) {
	return { id: resource.id, name: resource.name, data: resource.data ?? {} };
}

function queueResourceCommand({ clientId, pathDomain, info, operation, resource = null, resourceId = null, idempotencyKey = null }) {
	const commandType = `${info.command}.${operation}`;
	const commandId = idempotencyKey ? stableResourceCommandId(clientId, pathDomain, idempotencyKey) : null;
	let command = commandId ? getCommandById(commandId) : null;
	if (command) {
		if (command.clientId !== clientId || command.type !== commandType) {
			const err = new Error("idempotency_key_conflict");
			err.code = "idempotency_key_conflict";
			throw err;
		}
		return { command, idempotent: true };
	}
	const payload = operation === "upsert" ? { resource } : { resource_id: resourceId };
	try {
		command = enqueueCommand({
			id: commandId,
			clientId,
			remoteId: remoteResourceChannelId(clientId, info.capability),
			type: commandType,
			payload,
		});
	} catch (err) {
		if (err.statusCode === 400) throw err;
		if (commandId && getCommandById(commandId)) return { command: getCommandById(commandId), idempotent: true };
		throw err;
	}
	if (operation === "upsert") upsertRemoteResource({ clientId, domain: info.capability, resource });
	else deleteRemoteResource(clientId, info.capability, resourceId);
	return { command, idempotent: false };
}

function stableResourceCommandId(clientId, domain, idempotencyKey) {
	return `resource_${createHash("sha256").update(`${clientId}\0${domain}\0${idempotencyKey}`).digest("hex").slice(0, 32)}`;
}

function syncEventToApi(event) {
	return {
		id: event.id,
		client_id: event.clientId,
		remote_id: event.remoteId,
		type: event.type,
		payload: event.payload,
		received_at: event.receivedAt,
	};
}

function remoteWorkflowToApi(rwf, quotaWait = remoteQuotaWaits([rwf]).get(rwf.id) ?? null) {
	return {
		id: rwf.id,
		client_id: rwf.clientId,
		name: rwf.name,
		// The effective status: the stored one, or quota_wait / paused while the hub's wait is set (see effectiveRemoteStatus).
		status: effectiveRemoteStatus(rwf.status, quotaWait),
		local_id: rwf.localId,
		// The hub's quota wait for this workflow (contract row S6, camelCase in this view), or null.
		quotaWait,
		sandbox: rwf.sandbox ?? "docker",
		conversation_context: rwf.conversationContext ?? null,
		step_count: rwf.stepCount ?? 0,
		steps_pending_sync: rwf.stepsPendingSync ?? 0,
		agent: rwf.agent ?? null,
		recovery_model: rwf.recoveryModel ?? null,
		recovery_effort: rwf.recoveryEffort ?? null,
		tcp_selections: rwf.tcpSelections ?? [],
		resource_selections: rwf.resourceSelections ?? [],
		series_id: rwf.seriesId ?? null,
		scheduled_for: rwf.scheduledFor ?? null,
		schedule_state: rwf.scheduleState ?? null,
		next_run_at: rwf.nextRunAt ?? null,
		archived_at: rwf.archivedAt ?? null,
		created_by: rwf.createdBy ?? "server",
		created_at: rwf.createdAt,
	};
}

function seriesToApi(series) {
	return {
		id: series.id,
		client_id: series.clientId,
		name: series.name,
		spec: series.spec,
		timezone: series.timezone,
		include_previous: series.includePrevious,
		state: series.state,
		created_by: series.createdBy,
		created_at: series.createdAt,
		updated_at: series.updatedAt,
	};
}

function scheduleNoticeToApi(notice) {
	return {
		id: notice.id,
		series_id: notice.seriesId,
		remote_id: notice.remoteId,
		kind: notice.kind,
		reason: notice.reason,
		occurrences: notice.occurrences,
		created_at: notice.createdAt,
	};
}

// --- Scheduled series (D15–D22) -------------------------------------------
//
// The hub runs the schedule; the server only records what the operator
// decided (the series row) and sends it as workflow.set_schedule /
// workflow.cancel_schedule, both addressed to the SERIES so they still land
// when the instance the server last saw has already fired (D17).

/** Scheduling makes the hub run the workflow unattended, so it needs both (D22). */
const SCHEDULE_PERMISSIONS = ["client.workflows.execute", "client.workflows.manage"];
const SCHEDULE_COMMANDS = new Set(["workflow.set_schedule", "workflow.cancel_schedule"]);
/** A run in progress; changing its schedule would race the hub's own fire (409). */
// `quota_wait`: a launch deferred until the account's quota allows it (contract row S6).
const SCHEDULE_BUSY_STATUSES = new Set(["running", "waiting", "paused", "recovering", "quota_wait"]);

async function requireScheduleCapabilities(req, res) {
	for (const permission of SCHEDULE_PERMISSIONS) {
		if (!(await requireCapability(req, res, permission))) return false;
	}
	return true;
}

/** Same 409 shape as the resource commands, checked before anything is persisted. */
/** The 409 for a command the hub does not advertise in its capabilities.commands (the same shape as scheduleCapabilityError). */
function commandCapabilityError(client, type) {
	const commands = client?.capabilities?.commands;
	if (Array.isArray(commands) && commands.includes(type)) return null;
	return {
		error: "capability_unsupported",
		detail: `Client does not support ${type}`,
		required: { command: type },
	};
}

function scheduleCapabilityError(client, type) {
	const commands = client?.capabilities?.commands;
	if (Array.isArray(commands) && commands.includes(type)) return null;
	return {
		error: "capability_unsupported",
		detail: `Client does not support ${type}`,
		required: { command: type },
	};
}

function setScheduleCommandPayload(seriesId, schedule) {
	return {
		series_id: seriesId,
		spec: schedule.spec,
		timezone: schedule.timezone,
		include_previous: schedule.include_previous,
	};
}

/**
 * Point `remoteWorkflow` at a series (a new one, or its live one updated) and
 * queue workflow.set_schedule for it. The command is enqueued before the rows
 * change so a rejected payload leaves nothing half-written.
 */
function scheduleRemoteWorkflow({ remoteWorkflow, schedule }) {
	const current = remoteWorkflow.seriesId ? getSeries(remoteWorkflow.seriesId) : null;
	// A cancelled series is history: scheduling again starts a new series, as
	// the hub does for a cancelled instance.
	const live = current && current.state !== "cancelled" ? current : null;
	const seriesId = live?.id ?? randomUUID();
	const command = enqueueCommand({
		clientId: remoteWorkflow.clientId,
		remoteId: remoteWorkflow.id,
		type: "workflow.set_schedule",
		payload: setScheduleCommandPayload(seriesId, schedule),
	});
	const fields = { spec: schedule.spec, timezone: schedule.timezone, includePrevious: schedule.include_previous };
	const series = live
		? updateSeries(live.id, { ...fields, state: "active" })
		: createSeries({
				id: seriesId,
				clientId: remoteWorkflow.clientId,
				name: remoteWorkflow.name,
				...fields,
				createdBy: "server",
			});
	if (!live) setRemoteWorkflowScheduleFields(remoteWorkflow.id, { seriesId, scheduleState: null, nextRunAt: null });
	return { series, command };
}

function capabilityUnsupportedBody(info, type) {
	return {
		error: "capability_unsupported",
		detail: `Client does not support sync/v2 ${type}`,
		required: { resources_version: 2, domain: info.capability, command: type },
	};
}

/**
 * A template's command steps can be sent to a hub only when the hub advertises
 * `pipelines`, and only when every pipeline they run is one this hub's owner is
 * granted. Otherwise the step would reach the hub without its pipeline.
 * Returns { status, body } for a refusal, or null.
 */
function pipelineStepCapabilityError(client, commandSteps) {
	if (!client || !clientSupportsPipelines(client)) {
		return { status: 409, body: capabilityUnsupportedBody({ capability: "pipelines" }, "step.add") };
	}
	const granted = new Set(client.ownerUserId ? listSyncableCatalog(client.ownerUserId).pipelines.map((item) => item.id) : []);
	const missing = [...new Set(commandSteps.map((step) => step.pipelineId))].filter((id) => !granted.has(id));
	if (missing.length > 0) {
		return { status: 409, body: { error: "pipeline_not_synced", pipelineIds: missing } };
	}
	return null;
}

const isStandaloneStep = (step) => step?.kind === "standalone";

/**
 * Whether a command hands the hub a standalone step: one it adds, one it edits
 * (naming the kind or one of the four settings, or addressing a step that is
 * already one), or one among the steps of a create or of a template.
 */
function commandCarriesStandalone(type, payload, remoteId) {
	if (type === "step.add") return isStandaloneStep(payload);
	if (type === "step.edit") {
		if (payload.kind != null) return isStandaloneStep(payload);
		if (STANDALONE_FIELDS.some(([, wire]) => payload[wire] != null)) return true;
		return listRemoteSteps(remoteId).some((step) => step.stepKey === payload.step_key && isStandaloneStep(step));
	}
	if (type === "workflow.create_with_steps") return Array.isArray(payload.steps) && payload.steps.some(isStandaloneStep);
	if (type === "workflow.apply_template") return (getTemplate(payload.template_id)?.steps ?? []).some(isStandaloneStep);
	if (type === "template.upsert") return resourceHasStandaloneStep(payload.resource);
	return false;
}

/**
 * A step.edit that sets an effort, or changes the runner or kind that the stored effort depends on, judged on the STORED
 * step where the edit leaves something out: the step must be standalone, and the level one of its runner's. A named
 * effort is checked on its own. An edit that keeps the stored effort but names another runner is checked on that
 * level: the effort is kept (absent keeps), so a level the new agent lacks would be stored, and is refused instead.
 * Null when there is nothing to refuse. The step key is trimmed, as the command's is.
 */
function storedStepEffortError(remoteId, type, payload) {
	if (type !== "step.edit") return null;
	const stepKey = typeof payload.step_key === "string" ? payload.step_key.trim() : payload.step_key;
	const stored = listRemoteSteps(remoteId).find((step) => step.stepKey === stepKey);
	if (!stored) return null;
	const hasEffortKey = Object.hasOwn(payload, "standalone_effort");
	const namedEffort = typeof payload.standalone_effort === "string" && payload.standalone_effort.trim() !== "";
	let effort;
	if (hasEffortKey) {
		// An explicit null (or blank) clears the effort: nothing to judge.
		if (!namedEffort) return null;
		effort = payload.standalone_effort.trim();
	} else {
		// The stored effort is kept: judge it only when the edit changes what it depends on.
		effort = stored.standaloneEffort ?? null;
		if (effort === null) return null;
		if (!Object.hasOwn(payload, "standalone_runner") && payload.kind == null) return null;
	}
	const kind = payload.kind ?? stored.kind;
	if (kind !== "standalone") {
		// A kind change to another kind clears the step's own settings, as the hub does: only a named effort is refused.
		return hasEffortKey && namedEffort ? { field: "standalone_effort", code: "effort", message: "only a standalone step has this setting" } : null;
	}
	const runner = Object.hasOwn(payload, "standalone_runner") ? payload.standalone_runner : stored.standaloneRunner;
	const problem = effortProblem(typeof runner === "string" ? runner.trim() : null, effort);
	if (problem === null) return null;
	const message = hasEffortKey
		? problem
		: `${problem}; the stored effort is kept unless standalone_effort is sent (send the level for the new agent, or null)`;
	return { field: "standalone_effort", code: "effort", message };
}

/**
 * The effort errors of a template resource a client pushes (sync/v2 `template.upsert`, or one of a bundle): each step's
 * level checked as a template save checks it (efforts.mjs), and no effort on a step that is not standalone. Field paths
 * start with `prefix` (`resources.<n>.` in a bundle). Empty when there is nothing wrong.
 */
function templateResourceEffortErrors(resource, prefix = "") {
	const steps = Array.isArray(resource?.data?.steps) ? resource.data.steps : [];
	const errors = [];
	steps.forEach((step, index) => {
		const effort = step?.standaloneEffort;
		if (effort === undefined || effort === null || effort === "") return;
		const field = `${prefix}data.steps.${index}.standaloneEffort`;
		if (step.kind !== "standalone") {
			errors.push({ field, code: "effort", message: "only a standalone step has this setting" });
			return;
		}
		if (typeof effort !== "string") {
			errors.push({ field, code: "effort", message: "effort must be text" });
			return;
		}
		const runner = typeof step.standaloneRunner === "string" ? step.standaloneRunner.trim() : null;
		const problem = effortProblem(runner, effort.trim());
		if (problem !== null) errors.push({ field, code: "effort", message: problem });
	});
	return errors;
}

/** The same for a remote resource: only a template has steps. */
function resourceHasStandaloneStep(resource) {
	return Array.isArray(resource?.data?.steps) && resource.data.steps.some(isStandaloneStep);
}

/** The 409 body for a standalone step and a hub that does not run them, or null. */
function standaloneCapabilityError(client, type) {
	if (clientSupportsStandaloneSteps(client)) return null;
	return {
		error: "capability_unsupported",
		detail: "Client does not support standalone steps",
		required: { step_kinds: ["standalone"], command: type },
	};
}

function selectionCapabilityError(client, tcpSelections, resourceSelections) {
	if (tcpSelections.length) {
		const info = RESOURCE_DOMAINS["tcp-tools"];
		if (!clientSupportsResourceCommand(client, info, "tcp-tool.upsert")) {
			return capabilityUnsupportedBody(info, "tcp-tool.upsert");
		}
	}
	if (resourceSelections.length) {
		const info = RESOURCE_DOMAINS["resource-sets"];
		if (!clientSupportsResourceCommand(client, info, "resource-set.upsert")) {
			return capabilityUnsupportedBody(info, "resource-set.upsert");
		}
	}
	return null;
}

function catalogTcpToResource(tcp) {
	return { id: tcp.id, name: tcp.name, data: { tags: tcp.tags, tools: tcp.tools } };
}

function catalogResourceSetToResource(set) {
	return { id: set.id, name: set.name, data: { tags: set.tags, resources: set.resources } };
}

/**
 * Persist TCP/RCI selections and push them to the client.
 *
 * The hub rejects workflow.set_selection with 400 "context already injected"
 * once conversation context has been injected. The server does not store that
 * flag, so selection changes are accepted here; the client enforces the lock
 * when it applies the command.
 *
 * Upserts share the workflow remote_id sequence with set_selection so
 * claimPendingCommands delivers them before set_selection.
 */
function applyRemoteWorkflowSelections({ client, remoteId, tcpSelections, resourceSelections }) {
	const cap = selectionCapabilityError(client, tcpSelections, resourceSelections);
	if (cap) {
		const err = new Error("capability_unsupported");
		err.statusCode = 409;
		err.body = cap;
		throw err;
	}
	setRemoteWorkflowSelections(remoteId, { tcpSelections, resourceSelections });
	const commands = [];
	for (const sel of tcpSelections) {
		const tcp = getTcp(sel.tcpId);
		if (!tcp) continue;
		const resource = catalogTcpToResource(tcp);
		commands.push(
			enqueueCommand({
				clientId: client.id,
				remoteId,
				type: "tcp-tool.upsert",
				payload: { resource },
			}),
		);
		upsertRemoteResource({ clientId: client.id, domain: "tcp_tools", resource });
	}
	for (const sel of resourceSelections) {
		const set = getResourceSet(sel.resourceSetId);
		if (!set) continue;
		const resource = catalogResourceSetToResource(set);
		commands.push(
			enqueueCommand({
				clientId: client.id,
				remoteId,
				type: "resource-set.upsert",
				payload: { resource },
			}),
		);
		upsertRemoteResource({ clientId: client.id, domain: "resource_sets", resource });
	}
	commands.push(
		enqueueCommand({
			clientId: client.id,
			remoteId,
			type: "workflow.set_selection",
			payload: {
				tcp_selections: tcpSelections,
				resource_selections: resourceSelections,
			},
		}),
	);
	return commands;
}

function remoteStepToApi(step) {
	return {
		step_key: step.stepKey,
		kind: step.kind,
		// Null = inherited. Only a standalone step has them.
		...(isStandaloneStep(step) ? standaloneSettingsToWire(step) : {}),
		order_index: step.orderIndex,
		description: step.description,
		acceptance_criteria: step.acceptanceCriteria,
		manual_review: step.manualReview,
		use_subagent: step.useSubagent,
		max_retries: step.maxRetries,
		retry_interval_seconds: step.retryIntervalSeconds,
		recover_on_failure: step.recoverOnFailure === true,
		max_recoveries: step.maxRecoveries ?? 1,
		status: step.status,
		on_client: step.onClient,
		run_selected: step.runSelected !== false,
	};
}

/**
 * A template step's Failure recovery fields on the wire (the hub's step.add):
 * `recover_on_failure` and `max_recoveries`, with the step defaults (off, 1) for
 * a template stored before them. A hub from before Failure recovery ignores both.
 */
function templateStepRecoveryPayload(step) {
	return {
		recover_on_failure: step.recoverOnFailure === true,
		max_recoveries: normalizeMaxRecoveries(step.maxRecoveries),
	};
}

/**
 * One step given with a server-side remote create, as its step.add payload. The
 * Failure recovery fields ride only when given, so the hub applies its own step
 * defaults otherwise. So do a standalone step's settings: not given = inherited.
 */
function remoteCreateStepToAddPayload(step, stepKey) {
	const payload = {
		step_key: stepKey,
		description: step.description,
		manual_review: step.manual_review === true,
		use_subagent: step.use_subagent !== false,
		max_retries: step.max_retries ?? 0,
		retry_interval_seconds: step.retry_interval_seconds ?? 0,
	};
	if (typeof step.acceptance_criteria === "string" && step.acceptance_criteria.trim()) {
		payload.acceptance_criteria = step.acceptance_criteria.trim();
	}
	if (typeof step.recover_on_failure === "boolean") payload.recover_on_failure = step.recover_on_failure;
	if (typeof step.max_recoveries === "number") payload.max_recoveries = step.max_recoveries;
	if (isStandaloneStep(step)) {
		payload.kind = "standalone";
		payload.use_subagent = false;
		for (const [, wire] of STANDALONE_FIELDS) if (step[wire] !== undefined) payload[wire] = step[wire];
	}
	return payload;
}

/** Queue one step.add per step given with a remote create, after the template's steps. */
function enqueueCreateStepsOnRemote({ clientId, remoteId, steps }) {
	const usedKeys = listRemoteSteps(remoteId).map((s) => s.stepKey);
	return steps.map((step) => {
		const stepKey = nextRemoteStepKey(usedKeys);
		usedKeys.push(stepKey);
		const payload = remoteCreateStepToAddPayload(step, stepKey);
		const command = enqueueCommand({ clientId, remoteId, type: "step.add", payload });
		mirrorCommandToPlan({ remoteId, type: "step.add", payload });
		return command;
	});
}

export function templateStepToAddPayload(step, stepKey) {
	if (step.kind === "command") {
		// A command step: the hub runs the pipeline, with no subagent and no criteria.
		// Callers only reach this for a hub that advertises `pipelines`.
		return {
			step_key: stepKey,
			description: step.description,
			manual_review: false,
			use_subagent: false,
			max_retries: step.maxRetries ?? 0,
			retry_interval_seconds: step.retryIntervalSeconds ?? 0,
			kind: "command",
			pipeline_id: step.pipelineId,
			pipeline_inputs: { ...(step.pipelineInputs ?? {}) },
			// The branch agents (the hub's docs/pipelines.md, "Branch agents"). A hub
			// that predates them ignores both keys and runs the pipeline alone.
			...(step.onSuccessTask ? { on_success_task: step.onSuccessTask } : {}),
			...(step.onFailureTask ? { on_failure_task: step.onFailureTask } : {}),
			...templateStepRecoveryPayload(step),
		};
	}
	const payload = {
		step_key: stepKey,
		description: step.description,
		manual_review: step.manualReview === true,
		use_subagent: step.useSubagent !== false,
		max_retries: step.maxRetries ?? 0,
		retry_interval_seconds: step.retryIntervalSeconds ?? 0,
		...templateStepRecoveryPayload(step),
	};
	// Callers only reach this for a hub that runs standalone steps.
	if (isStandaloneStep(step)) Object.assign(payload, standaloneSettingsToWire(step), { kind: "standalone", use_subagent: false });
	if (typeof step.acceptanceCriteria === "string" && step.acceptanceCriteria.trim()) {
		payload.acceptance_criteria = step.acceptanceCriteria.trim();
	}
	if (Array.isArray(step.notes) && step.notes.length > 0) {
		const now = new Date().toISOString();
		payload.notes = step.notes.map((note) => ({
			...(typeof note.id === "string" && note.id ? { id: note.id } : {}),
			content: note.content,
			...(note.theme ? { theme: note.theme } : {}),
			source: normalizeNoteSource(note.source),
			createdAt: typeof note.createdAt === "string" && note.createdAt ? note.createdAt : now,
			updatedAt: typeof note.updatedAt === "string" && note.updatedAt ? note.updatedAt : now,
		}));
	}
	return payload;
}

function enqueueTemplateStepsOnRemote({ clientId, remoteId, template }) {
	const usedKeys = listRemoteSteps(remoteId).map((s) => s.stepKey);
	const commands = [];
	for (const step of template.steps ?? []) {
		const stepKey = nextRemoteStepKey(usedKeys);
		usedKeys.push(stepKey);
		const payload = templateStepToAddPayload(step, stepKey);
		const command = enqueueCommand({
			clientId,
			remoteId,
			type: "step.add",
			payload,
		});
		mirrorCommandToPlan({ remoteId, type: "step.add", payload });
		commands.push(command);
	}
	return commands;
}

const RUN_WORKFLOW_COMMANDS = new Set(["workflow.start", "workflow.resume", "workflow.restart"]);

function resolveRunCommandPayload(remoteId, type, payload = {}) {
	if (!RUN_WORKFLOW_COMMANDS.has(type)) return payload;
	const next = { ...payload };
	if (Array.isArray(next.step_keys) && next.step_keys.length > 0) {
		updateRemoteStepRunSelection(remoteId, next.step_keys);
		return next;
	}
	const saved = getRunSelectedStepKeys(remoteId);
	if (saved.length) return { ...next, step_keys: saved };
	return next;
}

function isOperatorSyncPath(pathname, method) {
	// Device-authenticated catalog pull stays on handleSyncRoute.
	if (pathname === "/api/sync/catalog") return false;
	if (method === "GET" && pathname === "/api/sync/clients") return true;
	if (method === "GET" && pathname === "/api/sync/events") return true;
	if (pathname === "/api/sync/remote-workflows" && (method === "GET" || method === "POST")) return true;
	if (method === "GET" && /^\/api\/sync\/remote-workflows\/[^/]+$/.test(pathname)) return true;
	if (method === "PATCH" && /^\/api\/sync\/remote-workflows\/[^/]+$/.test(pathname)) return true;
	if (method === "PATCH" && /^\/api\/sync\/remote-workflows\/[^/]+\/run-selection$/.test(pathname)) return true;
	if (method === "POST" && /^\/api\/sync\/remote-workflows\/[^/]+\/commands$/.test(pathname)) return true;
	if (method === "POST" && /^\/api\/sync\/remote-workflows\/[^/]+\/steps\/from-template$/.test(pathname)) return true;
	if (method === "PUT" && /^\/api\/sync\/remote-workflows\/[^/]+\/tcps$/.test(pathname)) return true;
	if (method === "PUT" && /^\/api\/sync\/remote-workflows\/[^/]+\/resource-sets$/.test(pathname)) return true;
	if (method === "DELETE" && /^\/api\/sync\/remote-workflows\/[^/]+$/.test(pathname)) return true;
	if ((method === "PUT" || method === "DELETE") && /^\/api\/sync\/remote-workflows\/[^/]+\/schedule$/.test(pathname)) return true;
	if (method === "GET" && pathname === "/api/sync/schedule-series") return true;
	if (/^\/api\/sync\/clients\/[^/]+\/(templates|tcp-tools|resource-sets|pipelines)(\/[^/]+)?$/.test(pathname)) return true;
	return false;
}

async function requireSyncClient(req, res) {
	const device = authenticatedDevice(req);
	if (device) {
		if (!device.scopes.includes("sync:write")) {
			sendJson(res, 403, { error: "scope_forbidden" });
			return null;
		}
		const client = getClientById(device.id);
		if (!client || client.deviceId !== device.id) {
			sendJson(res, 401, { error: "device_not_registered_for_sync" });
			return null;
		}
		return client;
	}
	if (DEVICE_LINKING_MODE === "required" || isMultiOrg()) {
		sendJson(res, 401, { error: "device_link_required" });
		return null;
	}
	const auth = req.headers.authorization ?? "";
	if (!auth.startsWith("Bearer ")) {
		sendJson(res, 401, { error: "unauthorized" });
		return null;
	}
	const client = getClientByTokenHash(hashToken(auth.slice(7)));
	if (!client || client.status !== "active") {
		sendJson(res, 401, { error: "unauthorized" });
		return null;
	}
	return client;
}

/**
 * Event types this server accepts on POST /api/sync/events, returned on
 * register and heartbeat. The hub may only emit a type listed here: one
 * unknown type makes the whole batch fail with 400, which stalls all sync.
 */
const SERVER_SYNC_CAPABILITIES = Object.freeze({
	events: Object.freeze([...EVENT_TYPES]),
	// /ingest accepts `events_encoding` + `events_encoded` (see ingest-encoding.mjs).
	ingest_encodings: Object.freeze([...INGEST_ENCODINGS]),
});

async function handleSyncRoute(req, res, pathname, url) {
	if (isOperatorSyncPath(pathname, req.method)) return false;

	if (req.method === "POST" && pathname === "/api/sync/register") {
		const device = authenticatedDevice(req);
		if ((DEVICE_LINKING_MODE === "required" || isMultiOrg()) && !device) return sendJson(res, 401, { error: "device_link_required" });
		if (device && !device.scopes.includes("sync:write")) return sendJson(res, 403, { error: "scope_forbidden" });
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("sync.register", body);
		if (!v.ok) return sendJson(res, 400, { errors: v.errors });
		const clientId = device ? device.id : randomUUID();
		const clientToken = device ? null : `sync_${randomTokenBytes().toString("hex")}`;
		const tokenHash = device ? `device:${device.id}` : hashToken(clientToken);
		const now = new Date().toISOString();
		const capabilities = { ...(v.value.capabilities ?? {}) };
		if (v.value.instance_id) capabilities.instance_id = v.value.instance_id;
		if (v.value.version) capabilities.version = v.value.version;
		const client = upsertClient({
			id: clientId,
			name: device?.name ?? v.value.name ?? v.value.display_name ?? null,
			tokenHash,
			capabilities: Object.keys(capabilities).length ? capabilities : null,
			lastSeenAt: now,
			createdAt: now,
			deviceId: device?.id ?? null,
			ownerUserId: device?.ownerUserId ?? null,
		});
		return sendJson(res, 201, {
			client_id: client.id,
			...(clientToken ? { client_token: clientToken } : {}),
			created_at: client.createdAt,
			owner: ownerConnectionPayload(device?.ownerUserId ?? client.ownerUserId),
			server_capabilities: SERVER_SYNC_CAPABILITIES,
		});
	}

	const client = await requireSyncClient(req, res);
	if (!client) return true;

	if (req.method === "GET" && pathname === "/api/sync/catalog") {
		if (!client.ownerUserId) return sendJson(res, 403, { error: "owner_required" });
		const owner = getAuthUserById(client.ownerUserId);
		const permissions = owner ? getAuthUserPermissions(owner) : [];
		const syncable = listSyncableCatalog(client.ownerUserId);
		const tcpIds = new Set(syncable.tcps.map((item) => item.id));
		const resourceSetIds = new Set(syncable.resourceSets.map((item) => item.id));
		// Pipelines go only to a hub that advertises the `pipelines` capability
		// (sync/v2 resources). For any other hub the pipelines domain is left out
		// entirely, and so is every template with a command step: a template
		// without its pipeline would not do what it says.
		const hubRunsPipelines = clientSupportsPipelines(client);
		const pipelinesAllowed = hubRunsPipelines && permissions.includes("client.pipelines.sync");
		const pipelineIds = new Set(pipelinesAllowed ? syncable.pipelines.map((item) => item.id) : []);
		// And so is a template with a standalone step, for a hub that does not run them.
		const hubRunsStandalone = clientSupportsStandaloneSteps(client);
		const templatesForHub = syncable.templates.filter((template) => {
			if (!hubRunsStandalone && template.steps.some(isStandaloneStep)) return false;
			const commandIds = template.pipelineIds ?? [];
			if (commandIds.length === 0) return true;
			return hubRunsPipelines && commandIds.every((id) => pipelineIds.has(id));
		});
		return sendJson(res, 200, {
			contract_version: "catalog-sync/v1",
			server_time: new Date().toISOString(),
			owner_id: client.ownerUserId,
			allowed: {
				templates: permissions.includes("client.templates.sync"),
				tcp_tools: permissions.includes("client.tcp-tools.sync"),
				resource_sets: permissions.includes("client.rci.sync"),
				pipelines: pipelinesAllowed,
			},
			// A hub without the `pipelines` capability gets no pipelines domain at all.
			...(hubRunsPipelines
				? {
						pipelines: syncable.pipelines.filter((pipeline) => pipelineIds.has(pipeline.id)).map((pipeline) => ({
							id: pipeline.id,
							name: pipeline.name,
							updatedAt: pipeline.updatedAt,
							// The YAML text is the pipeline. A pipeline holds no secret value:
							// `${{ secrets.NAME }}` only names a secret the hub owns.
							data: { tags: pipeline.tags, source: pipeline.source, sourceHash: pipeline.sourceHash },
						})),
					}
				: {}),
			templates: templatesForHub.map((template) => ({
				id: template.id,
				name: template.name,
				updatedAt: template.updatedAt,
				data: {
					tags: template.tags,
					steps: template.steps,
					tcpSelections: (template.tcpSelections ?? []).filter((selection) => tcpIds.has(selection.tcpId)),
					resourceSelections: (template.resourceSelections ?? []).filter((selection) =>
						resourceSetIds.has(selection.resourceSetId),
					),
				},
			})),
			tcp_tools: syncable.tcps.map((tcp) => ({
				id: tcp.id,
				name: tcp.name,
				updatedAt: tcp.updatedAt,
				data: { tags: tcp.tags, tools: tcp.tools },
			})),
			resource_sets: syncable.resourceSets.map((set) => ({
				id: set.id,
				name: set.name,
				updatedAt: set.updatedAt,
				data: { tags: set.tags, resources: set.resources },
			})),
		});
	}

	if (req.method === "POST" && pathname === "/api/sync/heartbeat") {
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("sync.heartbeat", body);
		if (!v.ok) return sendJson(res, 400, { errors: v.errors });
		const now = new Date().toISOString();
		const capabilities = {
			...(client.capabilities ?? {}),
			...(v.value.capabilities ?? {}),
			availability: v.value.status,
		};
		// A hub that went back to a version without `step_kinds` no longer sends it:
		// what it said before must not outlive that.
		if (v.value.capabilities && !v.value.capabilities.step_kinds) delete capabilities.step_kinds;
		const version = v.value.version ?? v.value.hub_version;
		if (version) capabilities.version = version;
		upsertClient({
			id: client.id,
			tokenHash: client.tokenHash,
			capabilities,
			lastSeenAt: now,
		});
		return sendJson(res, 200, {
			ok: true,
			server_time: now,
			owner: ownerConnectionPayload(client.ownerUserId),
			server_capabilities: SERVER_SYNC_CAPABILITIES,
		});
	}

	if (req.method === "GET" && pathname === "/api/sync/commands") {
		let limit = Number.parseInt(url.searchParams.get("limit") ?? "10", 10);
		if (!Number.isFinite(limit) || limit < 1) limit = 10;
		if (limit > 50) limit = 50;
		const commands = claimPendingCommands(client.id, { limit }).map(syncCommandToApi);
		return sendJson(res, 200, { commands });
	}

	const ackMatch = pathname.match(/^\/api\/sync\/commands\/([^/]+)\/ack$/);
	if (req.method === "POST" && ackMatch) {
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("sync.command_ack", body);
		if (!v.ok) return sendJson(res, 400, { errors: v.errors });
		const ackStatus = v.value.status === "applied" ? "acked" : "failed";
		const result = ackCommand({
			commandId: ackMatch[1],
			clientId: client.id,
			status: ackStatus,
			result: v.value.result ?? null,
			error: v.value.error ?? null,
		});
		if (!result.ok) {
			if (!result.command) return sendJson(res, 404, { error: "command_not_found" });
			return sendJson(res, 409, { error: "invalid_command_state" });
		}
		if (ackStatus === "acked" && v.value.local_id && v.value.remote_id) {
			updateRemoteWorkflowLocalId({
				remoteId: v.value.remote_id,
				clientId: client.id,
				localId: v.value.local_id,
			});
		}
		if (
			result.command &&
			(ackStatus === "acked" || (ackStatus === "failed" && result.command.type === "workflow.delete"))
		) {
			applyCommandAckToPlan({
				...result.command,
				status: ackStatus,
				ackError: typeof v.value.error?.message === "string" ? v.value.error.message : undefined,
			});
		}
		return sendJson(res, 200, {
			command_id: ackMatch[1],
			status: ackStatus,
			already_recorded: result.alreadyRecorded,
		});
	}

	if (req.method === "POST" && pathname === "/api/sync/events") {
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validateSyncEventBatch(body);
		if (!v.ok) return sendJson(res, 400, { errors: v.errors });
		const accepted = [];
		const rejected = [];
		const duplicates = [];
		for (const event of v.value.events) {
			if (syncEventTargetsForeignRemote(client, event)) {
				rejected.push({ id: event.id, reason: "foreign_remote_id" });
				log(`sync event rejected ${event.id}: foreign_remote_id (client ${client.id.slice(0, 8)})`);
				continue;
			}
			// Validated and applied BEFORE the event is stored, so a refused
			// announcement leaves no trace and a resend is judged afresh. A resend
			// of an accepted one finds its own row (idempotent) and then comes back
			// as a duplicate — both tell the hub the server knows the instance.
			if (event.type === "schedule.instance_created") {
				const applied = applyScheduleInstanceCreated({
					clientId: client.id,
					remoteId: event.remote_id || null,
					payload: event.payload ?? {},
				});
				if (!applied.ok) {
					rejected.push({ id: event.id, reason: applied.reason });
					log(`sync event rejected ${event.id}: ${applied.reason} (client ${client.id.slice(0, 8)})`);
					continue;
				}
			}
			const outcome = insertSyncEvent({
				id: event.id,
				clientId: client.id,
				remoteId: event.remote_id || null,
				type: event.type,
				payload: event.payload ?? {},
				receivedAt: event.created_at,
				device: client.deviceId ? { id: client.deviceId, ownerUserId: client.ownerUserId } : null,
			});
			if (outcome === "inserted") {
				accepted.push(event.id);
				mirrorScheduleSyncEvent({
					clientId: client.id,
					eventId: event.id,
					remoteId: event.remote_id || null,
					type: event.type,
					payload: event.payload ?? {},
					receivedAt: event.created_at,
				});
				if (event.type === "command.ack" && typeof event.payload?.command_id === "string") {
					recordCommandOutcome({
						commandId: event.payload.command_id,
						clientId: client.id,
						result: event.payload.result ?? null,
						error: event.payload.error ?? null,
					});
				}
				mirrorSyncEventToPlan({
					remoteId: event.remote_id || null,
					type: event.type,
					payload: event.payload ?? {},
				});
				mirrorResourceSyncEvent({
					clientId: client.id,
					type: event.type,
					payload: event.payload ?? {},
				});
			} else duplicates.push(event.id);
		}
		return sendJson(res, 200, { accepted, rejected, duplicates });
	}

	return false;
}

/**
 * True when a client event would touch a remote workflow owned by another
 * client. Events are mirrored into the plan by remote id alone, so without this
 * any registered client could flip another hub's workflow or step status.
 * `command.ack` is covered too: its mirror resolves the remote id from the
 * command row, which can delete the workflow on a `workflow.delete` ack.
 * Unknown remote ids stay accepted (clients report local-origin workflows).
 * Lookups go through the request's org DB, so another org's rows are never
 * visible here and a cross-org id is just "unknown" with nothing to mirror.
 */
function syncEventTargetsForeignRemote(client, event) {
	const remoteIds = [];
	if (event.remote_id) remoteIds.push(event.remote_id);
	if (event.type === "command.ack" && typeof event.payload?.command_id === "string") {
		const command = getCommandById(event.payload.command_id);
		if (command && command.clientId !== client.id) return true;
		if (command?.remoteId) remoteIds.push(command.remoteId);
	}
	return remoteIds.some((remoteId) => {
		const workflow = getRemoteWorkflowById(remoteId);
		return workflow != null && workflow.clientId !== client.id;
	});
}

async function handleOperatorSyncRoute(req, res, pathname, url) {
	if (!isOperatorSyncPath(pathname, req.method)) return false;

	const resourceBundleMatch = pathname.match(/^\/api\/sync\/clients\/([^/]+)\/(templates|tcp-tools|resource-sets)\/(export|import)$/);
	if (resourceBundleMatch && ((resourceBundleMatch[3] === "export" && req.method === "GET") || (resourceBundleMatch[3] === "import" && req.method === "POST"))) {
		const [, clientId, pathDomain, action] = resourceBundleMatch;
		const info = resourceDomainInfo(pathDomain);
		const client = getClientById(clientId);
		if (!client) return sendJson(res, 404, { error: "client_not_found" });
		if (!(await requireCapability(req, res, info.permissions[action]))) return true;
		if (action === "export") {
			if (!clientSupportsResourceDomain(client, info)) {
				return sendJson(res, 409, {
					error: "capability_unsupported",
					detail: `Client does not support sync/v2 ${info.capability}`,
					required: { resources_version: 2, domain: info.capability },
				});
			}
			const bundle = {
				contract_version: "sync/v2",
				domain: info.capability,
				resources: listRemoteResources(clientId, info.capability).map(publicResourceBundleItem),
			};
			return sendJson(res, 200, bundle, {
				"content-disposition": `attachment; filename="${pathDomain}-export.json"`,
			});
		}
		const commandType = `${info.command}.upsert`;
		if (!clientSupportsResourceCommand(client, info, commandType)) {
			return sendJson(res, 409, {
				error: "capability_unsupported",
				detail: `Client does not support sync/v2 ${commandType}`,
				required: { resources_version: 2, domain: info.capability, command: commandType },
			});
		}
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("sync.resource.import", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		if (v.value.domain && v.value.domain !== info.capability) {
			return sendJson(res, 422, {
				errors: [{ field: "domain", code: "mismatch", message: "Bundle domain must match the import path" }],
			});
		}
		if (pathDomain === "templates") {
			const effortErrors = v.value.resources.flatMap((resource, index) => templateResourceEffortErrors(resource, `resources.${index}.`));
			if (effortErrors.length > 0) return sendJson(res, 400, { errors: effortErrors });
		}
		if (pathDomain === "templates" && v.value.resources.some(resourceHasStandaloneStep)) {
			const cap = standaloneCapabilityError(client, commandType);
			if (cap) return sendJson(res, 409, cap);
		}
		const headerKey = req.headers["idempotency-key"];
		const bundleKey = typeof headerKey === "string" && headerKey.trim() ? headerKey.trim() : null;
		const commands = [];
		let created = false;
		try {
			for (const resource of v.value.resources) {
				const idempotencyKey = bundleKey ? `${bundleKey}:${resource.id}` : null;
				const queued = queueResourceCommand({
					clientId,
					pathDomain,
					info,
					operation: "upsert",
					resource,
					idempotencyKey,
				});
				if (!queued.idempotent) created = true;
				commands.push({ command: syncCommandToApi(queued.command), idempotent: queued.idempotent });
			}
		} catch (err) {
			if (err.code === "idempotency_key_conflict") return sendJson(res, 409, { error: "idempotency_key_conflict" });
			if (err.statusCode === 400) return sendJson(res, 422, { errors: err.errors });
			throw err;
		}
		return sendJson(res, created ? 201 : 200, { contract_version: "sync/v2", commands });
	}

	const resourceMatch = pathname.match(/^\/api\/sync\/clients\/([^/]+)\/(templates|tcp-tools|resource-sets|pipelines)(?:\/([^/]+))?$/);
	if (resourceMatch) {
		const [, clientId, pathDomain, resourceId] = resourceMatch;
		const info = resourceDomainInfo(pathDomain);
		const client = getClientById(clientId);
		if (!client) return sendJson(res, 404, { error: "client_not_found" });
		if (req.method === "GET" && !resourceId) {
			if (!(await requireCapability(req, res, "client.read"))) return true;
			return sendJson(res, 200, {
				contract_version: "sync/v2",
				resources: listRemoteResources(clientId, info.capability),
			});
		}
		if (!["POST", "PATCH", "DELETE"].includes(req.method) || (req.method === "POST" && resourceId)) return false;
		const permission = resourcePermissionForMethod(info, req.method);
		if (!(await requireCapability(req, res, permission))) return true;
		const operation = req.method === "DELETE" ? "delete" : "upsert";
		const commandType = `${info.command}.${operation}`;
		if (!clientSupportsResourceCommand(client, info, commandType)) {
			return sendJson(res, 409, {
				error: "capability_unsupported",
				detail: `Client does not support sync/v2 ${commandType}`,
				required: { resources_version: 2, domain: info.capability, command: commandType },
			});
		}
		let resource = null;
		if (operation === "upsert") {
			const body = await readJson(req, res);
			if (!body) return true;
			const v = validate("sync.resource.upsert", body);
			if (!v.ok) return sendJson(res, 422, { errors: v.errors });
			resource = v.value.resource;
			if (resourceId && resource.id !== resourceId) {
				return sendJson(res, 422, { errors: [{ field: "resource.id", code: "mismatch", message: "Resource id must match URL" }] });
			}
			if (pathDomain === "templates") {
				const effortErrors = templateResourceEffortErrors(resource);
				if (effortErrors.length > 0) return sendJson(res, 400, { errors: effortErrors });
			}
			if (pathDomain === "templates" && resourceHasStandaloneStep(resource)) {
				const cap = standaloneCapabilityError(client, commandType);
				if (cap) return sendJson(res, 409, cap);
			}
		}
		const effectiveResourceId = resourceId ?? resource?.id;
		if (!effectiveResourceId) return sendJson(res, 422, { error: "resource_id_required" });
		const headerKey = req.headers["idempotency-key"];
		const idempotencyKey = typeof headerKey === "string" && headerKey.trim() ? headerKey.trim() : null;
		try {
			const queued = queueResourceCommand({
				clientId,
				pathDomain,
				info,
				operation,
				resource,
				resourceId: effectiveResourceId,
				idempotencyKey,
			});
			if (queued.idempotent) return sendJson(res, 200, { command: syncCommandToApi(queued.command), idempotent: true });
			return sendJson(res, operation === "upsert" ? 201 : 200, { command: syncCommandToApi(queued.command), idempotent: false });
		} catch (err) {
			if (err.code === "idempotency_key_conflict") return sendJson(res, 409, { error: "idempotency_key_conflict" });
			if (err.statusCode === 400) return sendJson(res, 422, { errors: err.errors });
			throw err;
		}
	}

	if (req.method === "GET" && pathname === "/api/sync/clients") {
		if (!(await requireCapability(req, res, "client.read"))) return true;
		return sendJson(res, 200, { clients: listOnlineClients().map(syncClientToApi) });
	}

	if (req.method === "GET" && pathname === "/api/sync/events") {
		if (!(await requireCapability(req, res, "client.read"))) return true;
		const clientId = url.searchParams.get("client_id") || null;
		const remoteId = url.searchParams.get("remote_id") || null;
		let limit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
		if (!Number.isFinite(limit) || limit < 1) limit = 50;
		const events = listSyncEvents({ clientId, remoteId, limit }).map(syncEventToApi);
		return sendJson(res, 200, { events });
	}

	if (req.method === "GET" && pathname === "/api/sync/remote-workflows") {
		if (!(await requireCapability(req, res, "client.read"))) return true;
		const clientId = url.searchParams.get("client_id") || null;
		const rows = listRemoteWorkflows({ clientId });
		const quotaWaits = remoteQuotaWaits(rows);
		const workflows = rows.map((r) => remoteWorkflowToApi(r, quotaWaits.get(r.id) ?? null));
		return sendJson(res, 200, { remote_workflows: workflows });
	}

	const remoteDetailMatch = pathname.match(/^\/api\/sync\/remote-workflows\/([^/]+)$/);
	if (req.method === "GET" && remoteDetailMatch) {
		if (!(await requireCapability(req, res, "client.read"))) return true;
		const detail = getRemoteWorkflowDetail(remoteDetailMatch[1]);
		if (!detail) return sendJson(res, 404, { error: "remote_workflow_not_found" });
		const series = detail.workflow.seriesId ? getSeries(detail.workflow.seriesId) : null;
		return sendJson(res, 200, {
			remote_workflow: remoteWorkflowToApi(detail.workflow),
			series: series ? seriesToApi(series) : null,
			steps: detail.steps.map(remoteStepToApi),
			pending_commands: detail.pendingCommands.map(syncCommandToApi),
			recent_commands: detail.recentCommands.map(syncCommandToApi),
		});
	}

	if (req.method === "PATCH" && remoteDetailMatch) {
		if (!(await requireCapability(req, res, "client.workflows.manage"))) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		const remoteWorkflow = getRemoteWorkflowById(remoteDetailMatch[1]);
		if (!remoteWorkflow) return sendJson(res, 404, { error: "remote_workflow_not_found" });
		const context =
			typeof body.conversation_context === "string" ? body.conversation_context.trim() : null;
		if (context === null) return sendJson(res, 400, { error: "conversation_context_required" });
		const updated = updateRemoteWorkflowContext(remoteWorkflow.id, context);
		let contextCommand = null;
		try {
			contextCommand = enqueueCommand({
				clientId: remoteWorkflow.clientId,
				remoteId: remoteWorkflow.id,
				type: "workflow.set_context",
				payload: { conversation_context: context },
			});
			mirrorCommandToPlan({
				remoteId: remoteWorkflow.id,
				type: "workflow.set_context",
				payload: { conversation_context: context },
			});
		} catch (err) {
			if (err.statusCode === 400) return sendJson(res, 400, { errors: err.errors });
			throw err;
		}
		return sendJson(res, 200, {
			remote_workflow: remoteWorkflowToApi(updated),
			command: syncCommandToApi(contextCommand),
		});
	}

	if (req.method === "POST" && pathname === "/api/sync/remote-workflows") {
		if (!(await requireCapability(req, res, "client.workflows.create"))) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("sync.remote_workflow.create", body);
		if (!v.ok) return sendJson(res, 400, { errors: v.errors });
		const schedule = v.value.schedule ?? null;
		if (schedule && !(await requireScheduleCapabilities(req, res))) return true;
		let template = null;
		if (v.value.template_id) {
			if (!(await requireCapability(req, res, "templates.read"))) return true;
			template = getTemplate(v.value.template_id);
			if (!template) return sendJson(res, 404, { error: "unknown_template" });
		}
		const client = getClientById(v.value.client_id);
		if (!client || client.status !== "active") {
			return sendJson(res, 404, { error: "client_not_found" });
		}
		const agentError = validateClientAgent(client, v.value.agent);
		if (agentError) return sendJson(res, 422, { errors: [agentError] });
		if (schedule) {
			const cap = scheduleCapabilityError(client, "workflow.set_schedule");
			if (cap) return sendJson(res, 409, cap);
		}
		let templateTcpSelections = [];
		let templateResourceSelections = [];
		if (template) {
			try {
				templateTcpSelections = validateRemoteTcpSelections(template.tcpSelections);
				templateResourceSelections = validateRemoteResourceSelections(template.resourceSelections);
			} catch (err) {
				if (err.statusCode === 422) return sendJson(res, 422, { error: err.code });
				throw err;
			}
			const cap = selectionCapabilityError(client, templateTcpSelections, templateResourceSelections);
			if (cap) return sendJson(res, 409, cap);
			const commandSteps = (template.steps ?? []).filter((step) => step.kind === "command");
			const pipelineCap = commandSteps.length ? pipelineStepCapabilityError(client, commandSteps) : null;
			if (pipelineCap) return sendJson(res, pipelineCap.status, pipelineCap.body);
		}
		if ([...(template?.steps ?? []), ...(v.value.steps ?? [])].some(isStandaloneStep)) {
			const cap = standaloneCapabilityError(client, "step.add");
			if (cap) return sendJson(res, 409, cap);
		}
		const remoteId = randomUUID();
		const conversationContext = v.value.conversation_context?.trim() || null;
		createRemoteWorkflow({
			id: remoteId,
			clientId: client.id,
			name: v.value.name,
			status: "pending",
			conversationContext,
			sandbox: "docker",
			agent: v.value.agent ?? null,
			templateId: template?.id ?? null,
			recoveryModel: v.value.recovery_model?.trim() || null,
			recoveryEffort: v.value.recovery_effort ?? null,
		});
		const payload = { name: v.value.name, sandbox: "docker" };
		if (v.value.agent) payload.agent = v.value.agent;
		// Failure recovery's model rides on workflow.create only when given: the
		// hub refuses a model its runner has not enabled, and none = the CLI default.
		if (v.value.recovery_model?.trim()) payload.recovery_model = v.value.recovery_model.trim();
		// The same for its effort (efforts.mjs): given, or the CLI's own default.
		if (v.value.recovery_effort) payload.recovery_effort = v.value.recovery_effort;
		let command;
		let contextCommand = null;
		let stepCommands = [];
		let selectionCommands = [];
		let scheduled = null;
		try {
			command = enqueueCommand({
				clientId: client.id,
				remoteId,
				type: "workflow.create",
				payload,
			});
			if (conversationContext) {
				contextCommand = enqueueCommand({
					clientId: client.id,
					remoteId,
					type: "workflow.set_context",
					payload: { conversation_context: conversationContext },
				});
			}
			if (template) {
				stepCommands = enqueueTemplateStepsOnRemote({
					clientId: client.id,
					remoteId,
					template,
				});
				if (templateTcpSelections.length || templateResourceSelections.length) {
					selectionCommands = applyRemoteWorkflowSelections({
						client,
						remoteId,
						tcpSelections: templateTcpSelections,
						resourceSelections: templateResourceSelections,
					});
				}
			}
			// The steps given with the create itself (each with its Failure recovery fields).
			if (Array.isArray(v.value.steps) && v.value.steps.length > 0) {
				stepCommands = stepCommands.concat(
					enqueueCreateStepsOnRemote({ clientId: client.id, remoteId, steps: v.value.steps }),
				);
			}
			// Last, so the hub has the workflow, its context, steps and selections
			// before it arms it: the first instance is complete when it can fire.
			if (schedule) scheduled = scheduleRemoteWorkflow({ remoteWorkflow: getRemoteWorkflowById(remoteId), schedule });
		} catch (err) {
			if (err.statusCode === 409 && err.body) return sendJson(res, 409, err.body);
			if (err.statusCode === 400) return sendJson(res, 400, { errors: err.errors });
			throw err;
		}
		const detail = getRemoteWorkflowDetail(remoteId);
		return sendJson(res, 201, {
			remote_workflow: remoteWorkflowToApi(detail.workflow),
			command: syncCommandToApi(command),
			context_command: contextCommand ? syncCommandToApi(contextCommand) : null,
			step_commands: stepCommands.map(syncCommandToApi),
			selection_commands: selectionCommands.map(syncCommandToApi),
			series: scheduled ? seriesToApi(scheduled.series) : null,
			schedule_command: scheduled ? syncCommandToApi(scheduled.command) : null,
		});
	}

	const runSelectionMatch = pathname.match(/^\/api\/sync\/remote-workflows\/([^/]+)\/run-selection$/);
	if (req.method === "PATCH" && runSelectionMatch) {
		if (!(await requireCapability(req, res, "client.workflows.manage"))) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("sync.remote_workflow.run_selection", body);
		if (!v.ok) return sendJson(res, 400, { errors: v.errors });
		const remoteWorkflow = getRemoteWorkflowById(runSelectionMatch[1]);
		if (!remoteWorkflow) return sendJson(res, 404, { error: "remote_workflow_not_found" });
		const stepKeys = updateRemoteStepRunSelection(remoteWorkflow.id, v.value.step_keys);
		const detail = getRemoteWorkflowDetail(remoteWorkflow.id);
		return sendJson(res, 200, {
			step_keys: stepKeys,
			steps: detail.steps.map(remoteStepToApi),
		});
	}

	const commandMatch = pathname.match(/^\/api\/sync\/remote-workflows\/([^/]+)\/commands$/);
	if (req.method === "POST" && commandMatch) {
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("sync.remote_workflow.enqueue_command", body);
		if (!v.ok) return sendJson(res, 400, { errors: v.errors });
		// A raw set_schedule here would arm the hub with no series row behind it.
		if (SCHEDULE_COMMANDS.has(v.value.type)) {
			return sendJson(res, 422, {
				errors: [{ field: "type", code: "use_schedule_endpoint", message: "Use PUT/DELETE /api/sync/remote-workflows/:id/schedule" }],
			});
		}
		const permission = workflowCommandPermission(v.value.type);
		if (!(await requireCapability(req, res, permission))) return true;
		const remoteWorkflow = getRemoteWorkflowById(commandMatch[1]);
		if (!remoteWorkflow) return sendJson(res, 404, { error: "remote_workflow_not_found" });
		// A hub that does not advertise the quota recheck is refused, never sent a command it cannot run (contract row S3).
		if (v.value.type === "workflow.quota_recheck") {
			const cap = commandCapabilityError(getClientById(remoteWorkflow.clientId), v.value.type);
			if (cap) return sendJson(res, 409, cap);
		}
		let payload = resolveRunCommandPayload(remoteWorkflow.id, v.value.type, v.value.payload ?? {});
		if (RUN_WORKFLOW_COMMANDS.has(v.value.type) && (!Array.isArray(payload.step_keys) || !payload.step_keys.length)) {
			return sendJson(res, 422, {
				errors: [{ field: "payload.step_keys", code: "required", message: "Select at least one step to run" }],
			});
		}
		const effortError = storedStepEffortError(remoteWorkflow.id, v.value.type, payload);
		if (effortError) return sendJson(res, 400, { errors: [effortError] });
		if (commandCarriesStandalone(v.value.type, payload, remoteWorkflow.id)) {
			const cap = standaloneCapabilityError(getClientById(remoteWorkflow.clientId), v.value.type);
			if (cap) return sendJson(res, 409, cap);
			// A standalone step never has a subagent, whatever the caller's form sends.
			if (payload.use_subagent === true) payload = { ...payload, use_subagent: false };
		}
		let command;
		try {
			command = enqueueCommand({
				clientId: remoteWorkflow.clientId,
				remoteId: remoteWorkflow.id,
				type: v.value.type,
				payload,
			});
			mirrorCommandToPlan({
				remoteId: remoteWorkflow.id,
				type: v.value.type,
				payload,
			});
		} catch (err) {
			if (err.statusCode === 400) return sendJson(res, 400, { errors: err.errors });
			throw err;
		}
		return sendJson(res, 201, { command: syncCommandToApi(command) });
	}

	const fromTemplateMatch = pathname.match(/^\/api\/sync\/remote-workflows\/([^/]+)\/steps\/from-template$/);
	if (req.method === "POST" && fromTemplateMatch) {
		if (!(await requireCapability(req, res, "client.workflows.steps.add"))) return true;
		if (!(await requireCapability(req, res, "templates.read"))) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("sync.remote_workflow.steps_from_template", body);
		if (!v.ok) return sendJson(res, 400, { errors: v.errors });
		const remoteWorkflow = getRemoteWorkflowById(fromTemplateMatch[1]);
		if (!remoteWorkflow) return sendJson(res, 404, { error: "remote_workflow_not_found" });
		const template = getTemplate(v.value.template_id);
		if (!template) return sendJson(res, 404, { error: "unknown_template" });
		const client = getClientById(remoteWorkflow.clientId);
		let incomingTcp = [];
		let incomingRci = [];
		try {
			incomingTcp = validateRemoteTcpSelections(template.tcpSelections);
			incomingRci = validateRemoteResourceSelections(template.resourceSelections);
		} catch (err) {
			if (err.statusCode === 422) return sendJson(res, 422, { error: err.code });
			throw err;
		}
		const commandSteps = (template.steps ?? []).filter((step) => step.kind === "command");
		const pipelineCap = commandSteps.length ? pipelineStepCapabilityError(client, commandSteps) : null;
		if (pipelineCap) return sendJson(res, pipelineCap.status, pipelineCap.body);
		if ((template.steps ?? []).some(isStandaloneStep)) {
			const cap = standaloneCapabilityError(client, "step.add");
			if (cap) return sendJson(res, 409, cap);
		}
		const mergedTcp = mergeTcpSelections(remoteWorkflow.tcpSelections, incomingTcp);
		const mergedRci = mergeResourceSelections(remoteWorkflow.resourceSelections, incomingRci);
		const applySelections = incomingTcp.length > 0 || incomingRci.length > 0;
		if (applySelections) {
			const cap = selectionCapabilityError(client, mergedTcp, mergedRci);
			if (cap) return sendJson(res, 409, cap);
		}
		let stepCommands;
		let selectionCommands = [];
		try {
			stepCommands = enqueueTemplateStepsOnRemote({
				clientId: remoteWorkflow.clientId,
				remoteId: remoteWorkflow.id,
				template,
			});
			if (applySelections) {
				selectionCommands = applyRemoteWorkflowSelections({
					client,
					remoteId: remoteWorkflow.id,
					tcpSelections: mergedTcp,
					resourceSelections: mergedRci,
				});
			}
		} catch (err) {
			if (err.statusCode === 409 && err.body) return sendJson(res, 409, err.body);
			if (err.statusCode === 400) return sendJson(res, 400, { errors: err.errors });
			throw err;
		}
		const detail = getRemoteWorkflowDetail(remoteWorkflow.id);
		return sendJson(res, 201, {
			remote_workflow: remoteWorkflowToApi(detail.workflow),
			steps: detail.steps.map(remoteStepToApi),
			commands: stepCommands.map(syncCommandToApi),
			selection_commands: selectionCommands.map(syncCommandToApi),
		});
	}

	const setTcpsMatch = pathname.match(/^\/api\/sync\/remote-workflows\/([^/]+)\/tcps$/);
	if (req.method === "PUT" && setTcpsMatch) {
		if (!(await requireCapability(req, res, "client.workflows.manage"))) return true;
		if (!(await requireCapability(req, res, "tcp-tools.read"))) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("sync.remote_workflow.set_tcps", body);
		if (!v.ok) return sendJson(res, 400, { errors: v.errors });
		const remoteWorkflow = getRemoteWorkflowById(setTcpsMatch[1]);
		if (!remoteWorkflow) return sendJson(res, 404, { error: "remote_workflow_not_found" });
		const client = getClientById(remoteWorkflow.clientId);
		let tcpSelections;
		try {
			tcpSelections = validateRemoteTcpSelections(v.value.tcp_selections);
		} catch (err) {
			if (err.statusCode === 422) return sendJson(res, 422, { error: err.code });
			throw err;
		}
		const resourceSelections = remoteWorkflow.resourceSelections ?? [];
		const cap = selectionCapabilityError(client, tcpSelections, resourceSelections);
		if (cap) return sendJson(res, 409, cap);
		let commands;
		try {
			commands = applyRemoteWorkflowSelections({
				client,
				remoteId: remoteWorkflow.id,
				tcpSelections,
				resourceSelections,
			});
		} catch (err) {
			if (err.statusCode === 409 && err.body) return sendJson(res, 409, err.body);
			if (err.statusCode === 400) return sendJson(res, 400, { errors: err.errors });
			throw err;
		}
		const detail = getRemoteWorkflowDetail(remoteWorkflow.id);
		return sendJson(res, 200, {
			remote_workflow: remoteWorkflowToApi(detail.workflow),
			commands: commands.map(syncCommandToApi),
		});
	}

	const setResourceSetsMatch = pathname.match(/^\/api\/sync\/remote-workflows\/([^/]+)\/resource-sets$/);
	if (req.method === "PUT" && setResourceSetsMatch) {
		if (!(await requireCapability(req, res, "client.workflows.manage"))) return true;
		if (!(await requireCapability(req, res, "rci.read"))) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("sync.remote_workflow.set_resource_sets", body);
		if (!v.ok) return sendJson(res, 400, { errors: v.errors });
		const remoteWorkflow = getRemoteWorkflowById(setResourceSetsMatch[1]);
		if (!remoteWorkflow) return sendJson(res, 404, { error: "remote_workflow_not_found" });
		const client = getClientById(remoteWorkflow.clientId);
		let resourceSelections;
		try {
			resourceSelections = validateRemoteResourceSelections(v.value.resource_selections);
		} catch (err) {
			if (err.statusCode === 422) return sendJson(res, 422, { error: err.code });
			throw err;
		}
		const tcpSelections = remoteWorkflow.tcpSelections ?? [];
		const cap = selectionCapabilityError(client, tcpSelections, resourceSelections);
		if (cap) return sendJson(res, 409, cap);
		let commands;
		try {
			commands = applyRemoteWorkflowSelections({
				client,
				remoteId: remoteWorkflow.id,
				tcpSelections,
				resourceSelections,
			});
		} catch (err) {
			if (err.statusCode === 409 && err.body) return sendJson(res, 409, err.body);
			if (err.statusCode === 400) return sendJson(res, 400, { errors: err.errors });
			throw err;
		}
		const detail = getRemoteWorkflowDetail(remoteWorkflow.id);
		return sendJson(res, 200, {
			remote_workflow: remoteWorkflowToApi(detail.workflow),
			commands: commands.map(syncCommandToApi),
		});
	}

	if (req.method === "GET" && pathname === "/api/sync/schedule-series") {
		if (!(await requireCapability(req, res, "client.read"))) return true;
		const clientId = url.searchParams.get("client_id") || null;
		const rows = listSeriesByClient(clientId);
		const instancesOf = new Map(rows.map((s) => [s.id, listSeriesInstances(s.id)]));
		// One quota lookup for every instance of the page, not one per instance.
		const quotaWaits = remoteQuotaWaits([...instancesOf.values()].flat());
		const series = rows.map((s) => ({
			...seriesToApi(s),
			instances: instancesOf.get(s.id).map((r) => remoteWorkflowToApi(r, quotaWaits.get(r.id) ?? null)),
			notices: listScheduleNotices(s.id).map(scheduleNoticeToApi),
		}));
		return sendJson(res, 200, { series });
	}

	const scheduleMatch = pathname.match(/^\/api\/sync\/remote-workflows\/([^/]+)\/schedule$/);
	if (req.method === "PUT" && scheduleMatch) {
		if (!(await requireScheduleCapabilities(req, res))) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("sync.remote_workflow.schedule", body);
		if (!v.ok) return sendJson(res, 400, { errors: v.errors });
		const remoteWorkflow = getRemoteWorkflowById(scheduleMatch[1]);
		if (!remoteWorkflow) return sendJson(res, 404, { error: "remote_workflow_not_found" });
		// The busy check reads the effective status, so a remote workflow held for quota is busy too.
		const quotaWait = remoteQuotaWaits([remoteWorkflow]).get(remoteWorkflow.id) ?? null;
		const effective = effectiveRemoteStatus(remoteWorkflow.status, quotaWait);
		if (SCHEDULE_BUSY_STATUSES.has(effective)) {
			return sendJson(res, 409, { error: "remote_workflow_busy", status: effective });
		}
		if (remoteWorkflow.status === "deleting") return sendJson(res, 409, { error: "remote_workflow_deleting" });
		const cap = scheduleCapabilityError(getClientById(remoteWorkflow.clientId), "workflow.set_schedule");
		if (cap) return sendJson(res, 409, cap);
		let scheduled;
		try {
			scheduled = scheduleRemoteWorkflow({ remoteWorkflow, schedule: v.value });
		} catch (err) {
			if (err.statusCode === 400) return sendJson(res, 400, { errors: err.errors });
			throw err;
		}
		return sendJson(res, 200, {
			remote_workflow: remoteWorkflowToApi(getRemoteWorkflowById(remoteWorkflow.id)),
			series: seriesToApi(scheduled.series),
			command: syncCommandToApi(scheduled.command),
		});
	}

	if (req.method === "DELETE" && scheduleMatch) {
		if (!(await requireScheduleCapabilities(req, res))) return true;
		const remoteWorkflow = getRemoteWorkflowById(scheduleMatch[1]);
		if (!remoteWorkflow) return sendJson(res, 404, { error: "remote_workflow_not_found" });
		const series = remoteWorkflow.seriesId ? getSeries(remoteWorkflow.seriesId) : null;
		if (!series) return sendJson(res, 404, { error: "schedule_not_found" });
		// Already cancelled: nothing left to tell the hub.
		if (series.state === "cancelled") {
			return sendJson(res, 200, { series: seriesToApi(series), command: null });
		}
		const cap = scheduleCapabilityError(getClientById(remoteWorkflow.clientId), "workflow.cancel_schedule");
		if (cap) return sendJson(res, 409, cap);
		let command;
		try {
			command = enqueueCommand({
				clientId: remoteWorkflow.clientId,
				remoteId: remoteWorkflow.id,
				type: "workflow.cancel_schedule",
				payload: { series_id: series.id },
			});
		} catch (err) {
			if (err.statusCode === 400) return sendJson(res, 400, { errors: err.errors });
			throw err;
		}
		const cancelled = updateSeries(series.id, { state: "cancelled" });
		return sendJson(res, 200, { series: seriesToApi(cancelled), command: syncCommandToApi(command) });
	}

	const deleteMatch = pathname.match(/^\/api\/sync\/remote-workflows\/([^/]+)$/);
	if (req.method === "DELETE" && deleteMatch) {
		if (!(await requireCapability(req, res, "client.workflows.manage"))) return true;
		const remoteWorkflow = getRemoteWorkflowById(deleteMatch[1]);
		if (!remoteWorkflow) return sendJson(res, 404, { error: "remote_workflow_not_found" });
		let body = {};
		if (req.headers["content-type"]?.includes("application/json")) {
			const parsed = await readJson(req, res);
			if (!parsed) return true;
			body = parsed;
		}
		const payload = body.force === true ? { force: true } : {};
		let command;
		try {
			command = enqueueCommand({
				clientId: remoteWorkflow.clientId,
				remoteId: remoteWorkflow.id,
				type: "workflow.delete",
				payload,
			});
		} catch (err) {
			if (err.statusCode === 400) return sendJson(res, 400, { errors: err.errors });
			throw err;
		}
		updateRemoteWorkflowStatus(remoteWorkflow.id, "deleting");
		return sendJson(res, 200, { command: syncCommandToApi(command) });
	}

	return false;
}

function deviceLinkEnabled() {
	return DEVICE_LINKING_MODE === "optional" || DEVICE_LINKING_MODE === "required";
}

function linkCredential(req) {
	const auth = req.headers.authorization ?? "";
	return auth.startsWith("Target-Link ") ? auth.slice("Target-Link ".length) : null;
}

function deviceCredential(req) {
	const auth = req.headers.authorization ?? "";
	const match = /^Target-Device v1 ([^.]+)\.(.+)$/.exec(auth);
	if (!match) return null;
	return { deviceId: match[1], secret: match[2] };
}

function authenticatedDevice(req) {
	const credential = deviceCredential(req);
	if (!credential) return null;
	return authenticateDevice({ deviceId: credential.deviceId, secretHash: hashToken(credential.secret) });
}

/** Paths a disabled org's session may still call: leave, or switch to another active org. */
const DISABLED_ORG_EXEMPT = new Set(["POST /api/auth/logout", "POST /api/auth/select-org"]);

/**
 * Resolve the organization from the authenticated principal, then refuse orgs
 * that are gone (401) or disabled (403 `org_disabled`). Superusers resolve to
 * the default org, which can be neither, so they are never blocked.
 * Returns null when this function already wrote the response.
 */
async function resolveRequestOrg(req, res, pathname) {
	const orgId = await resolvePrincipalOrg(req, res, pathname);
	if (orgId == null || orgId === DEFAULT_ORG_ID) return orgId;
	const org = getOrganization(orgId);
	if (!org) {
		sendJson(res, 401, { error: "unauthorized" });
		return null;
	}
	if (org.status === "disabled" && !DISABLED_ORG_EXEMPT.has(`${req.method} ${pathname}`)) {
		sendJson(res, 403, { error: "org_disabled" });
		return null;
	}
	return orgId;
}

/**
 * Resolve the organization from the authenticated principal — never from the
 * body org field or Host header. Unknown principals get 401 without naming orgs.
 * Returns null when this function already wrote the response.
 */
async function resolvePrincipalOrg(req, res, pathname) {
	// Login / setup / reset carry the org in the control-plane directories even
	// when TARGET_MULTI_ORG is off — otherwise a newly provisioned org's first
	// admin cannot complete invite setup (the request would wrap "default").
	if (req.method === "POST" && (pathname === "/api/auth/login" || pathname === "/api/auth/forgot-password")) {
		const body = await peekJson(req);
		const email = typeof body?.email === "string" ? body.email : null;
		if (email && getSuperuserByEmail(email)) return DEFAULT_ORG_ID;
		return DEFAULT_ORG_ID;
	}

	if (req.method === "POST" && (pathname === "/api/auth/setup" || pathname === "/api/auth/reset-password")) {
		const body = await peekJson(req);
		const token = typeof body?.token === "string" ? body.token : null;
		const dir = token ? getTokenDirectory(hashToken(token)) : null;
		if (dir && dir.orgId == null) return DEFAULT_ORG_ID;
		return dir?.orgId ?? DEFAULT_ORG_ID;
	}

	if (!isMultiOrg()) {
		const jwt = readToken(req);
		if (jwt) {
			const payload = verifyJwt(jwt, getJwtSecret());
			if (payload && typeof payload.sub === "string" && payload.su !== true) {
				const orgId = typeof payload.org === "string" && payload.org ? payload.org : DEFAULT_ORG_ID;
				if (orgId !== DEFAULT_ORG_ID) {
					const dir = getUserDirectoryByOrgUser(orgId, payload.sub);
					if (!dir) {
						sendJson(res, 401, { error: "unauthorized" });
						return null;
					}
					return orgId;
				}
			}
		}
		return DEFAULT_ORG_ID;
	}

	const deviceCred = deviceCredential(req);
	if (deviceCred) {
		const dir = getDeviceDirectory(deviceCred.deviceId);
		if (!dir) {
			sendJson(res, 401, { error: "unauthorized" });
			return null;
		}
		return dir.orgId;
	}

	if (pathname === "/ingest" || pathname === "/api/sync/register") {
		sendJson(res, 401, { error: "device_link_required" });
		return null;
	}

	if (pathname.startsWith("/api/device-links/") && linkCredential(req)) {
		const requestId = pathname.match(/\/api\/device-links\/requests\/([^/]+)/)?.[1];
		const row = requestId ? getControlLinkRequest(requestId) : null;
		if (row?.org_id) return row.org_id;
		return DEFAULT_ORG_ID;
	}

	const jwt = readToken(req);
	if (jwt) {
		const payload = verifyJwt(jwt, getJwtSecret());
		if (payload && typeof payload.sub === "string") {
			if (payload.su === true) {
				const su = getSuperuserById(payload.sub);
				if (!su) {
					sendJson(res, 401, { error: "unauthorized" });
					return null;
				}
				return DEFAULT_ORG_ID;
			}
			const orgId = typeof payload.org === "string" && payload.org ? payload.org : DEFAULT_ORG_ID;
			const dir = getUserDirectoryByOrgUser(orgId, payload.sub);
			if (!dir) {
				sendJson(res, 401, { error: "unauthorized" });
				return null;
			}
			return orgId;
		}
	}

	return DEFAULT_ORG_ID;
}

function verifyDisconnectProof(req, body, credential) {
	const timestamp = typeof req.headers["x-target-date"] === "string" ? req.headers["x-target-date"] : "";
	const nonce = typeof req.headers["x-target-nonce"] === "string" ? req.headers["x-target-nonce"] : "";
	const signature = typeof req.headers["x-target-signature"] === "string" ? req.headers["x-target-signature"] : "";
	const at = Date.parse(timestamp);
	if (!timestamp || !nonce || !signature || !Number.isFinite(at) || Math.abs(Date.now() - at) > 5 * 60_000) return null;
	if (!/^[A-Za-z0-9_-]{16,256}$/.test(nonce)) return null;
	const material = getDeviceDisconnectAuthentication({ deviceId: credential.deviceId, secretHash: hashToken(credential.secret) });
	if (!material || !material.scopes_json.includes("sync:write")) return null;
	let publicKey;
	let sig;
	try {
		const raw = Buffer.from(material.public_key, "base64url");
		if (raw.length !== 32) return null;
		// RFC 8410 SubjectPublicKeyInfo prefix for an Ed25519 raw public key.
		publicKey = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });
		sig = Buffer.from(signature, "base64url");
	} catch {
		return null;
	}
	const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
	const canonical = `target-device-v1\nPOST\n/api/device-links/devices/self/disconnect\n${hash}\n${timestamp}\n${nonce}\n${credential.deviceId}`;
	if (!verify(null, Buffer.from(canonical), publicKey, sig)) return null;
	if (!consumeDeviceRequestNonce({ deviceId: credential.deviceId, nonce, expiresAt: new Date(at + 5 * 60_000).toISOString() })) return null;
	return material;
}

function deviceLinkDbError(res, err) {
	const status = {
		owner_not_found: 404,
		link_request_not_found: 404,
		device_not_found: 404,
		invalid_link_credential: 401,
		invalid_device_credential: 401,
		scope_forbidden: 403,
		already_consumed: 409,
		idempotency_conflict: 409,
		invalid_link_state: 409,
		device_not_active: 409,
		invalid_link_request: 422,
		invalid_device_scopes: 422,
	}[err?.code];
	if (!status) return false;
	sendJson(res, status, { error: err.code });
	return true;
}

async function handleDeviceLinkRoute(req, res, pathname, url) {
	if (!pathname.startsWith("/api/device-links/")) return false;
	if (!deviceLinkEnabled()) return sendJson(res, 404, { error: "device_linking_disabled" });

	const createPath = pathname === "/api/device-links/requests";
	if (req.method === "POST" && createPath) {
		const limited = checkRateLimit(req, "device-link-init");
		if (limited.limited) return rateLimited(res, limited.retryAfter);
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("device_link.create", body);
		if (!v.ok) return sendJson(res, 422, { error: "validation_failed", errors: v.errors });
		const idempotencyKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : null;
		if (idempotencyKey && (idempotencyKey.length > 128 || !/^[\x21-\x7e]+$/.test(idempotencyKey))) {
			return sendJson(res, 422, { error: "validation_failed", errors: [{ field: "Idempotency-Key", code: "string.pattern.base", message: "Invalid idempotency key" }] });
		}
		const requestId = `dlr_${randomTokenBytes().toString("base64url")}`;
		const pollingCredential = randomTokenBytes().toString("base64url");
		const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
		try {
			const request = createDeviceLinkRequest({
				id: requestId,
				idempotencyKey,
				idempotencyFingerprint: createHash("sha256").update(JSON.stringify(v.value)).digest("hex"),
				deviceName: v.value.device_name,
				hubVersion: v.value.hub_version ?? null,
				publicKey: v.value.public_key.value,
				scopes: v.value.requested_scopes,
				pollingCredentialHash: hashToken(pollingCredential),
				expiresAt,
			});
			// An idempotent replay must not reveal a credential issued on the first request.
			if (request.idempotent) return sendJson(res, 200, { request_id: request.id, state: request.status, expires_at: request.expiresAt, idempotent: true });
			return sendJson(res, 201, {
				request_id: request.id,
				state: request.status,
				browser_url: `${authOrigin()}/link/device/${encodeURIComponent(request.id)}`,
				polling_credential: pollingCredential,
				expires_at: request.expiresAt,
				poll_after_seconds: 3,
			});
		} catch (err) {
			if (deviceLinkDbError(res, err)) return true;
			throw err;
		}
	}

	const pollMatch = pathname.match(/^\/api\/device-links\/requests\/([^/]+)\/(poll|consume)$/);
	if (req.method === "POST" && pollMatch) {
		const [, requestId, operation] = pollMatch;
		const credential = linkCredential(req);
		if (!credential) return sendJson(res, 401, { error: "invalid_link_credential" });
		const credentialHash = hashToken(credential);
		const limited = checkRateLimit(req, `device-link-${operation}:${requestId}`);
		if (limited.limited) return rateLimited(res, limited.retryAfter);
		if (operation === "poll") {
			const request = authenticateDeviceLinkRequest({ requestId, pollingCredentialHash: credentialHash });
			if (!request) return sendJson(res, 401, { error: "invalid_link_credential" });
			return sendJson(res, 200, { request_id: request.id, state: request.status, expires_at: request.expiresAt, poll_after_seconds: 3 });
		}
		try {
			const deviceSecret = randomTokenBytes().toString("base64url");
			const device = consumeDeviceLinkRequest({
				requestId,
				pollingCredentialHash: credentialHash,
				deviceId: `dev_${randomTokenBytes().toString("base64url")}`,
				deviceSecretHash: hashToken(deviceSecret),
			});
			return sendJson(res, 201, {
				device: { id: device.id, status: device.status, scopes: device.scopes, credential_version: device.credentialVersion },
				device_secret: deviceSecret,
			});
		} catch (err) {
			if (deviceLinkDbError(res, err)) return true;
			throw err;
		}
	}

	const decisionMatch = pathname.match(/^\/api\/device-links\/requests\/([^/]+)\/(approve|deny)$/);
	if (req.method === "POST" && decisionMatch) {
		const user = await requireCapability(req, res, "devices.link");
		if (!user) return true;
		try {
			const request = decideDeviceLinkRequest({
				requestId: decisionMatch[1],
				ownerUserId: user.id,
				decision: decisionMatch[2] === "approve" ? "approved" : "denied",
			});
			return sendJson(res, 200, { request_id: request.id, state: request.status, device: { name: request.deviceName } });
		} catch (err) {
			if (deviceLinkDbError(res, err)) return true;
			throw err;
		}
	}

	if (req.method === "GET" && pathname === "/api/device-links/devices") {
		if (!(await requireCapability(req, res, "devices.manage"))) return true;
		return sendJson(res, 200, { devices: listLinkedDevices({ includeArchived: url.searchParams.get("history") === "1" }) });
	}

	const deviceAuditMatch = pathname.match(/^\/api\/device-links\/devices\/([^/]+)\/audit$/);
	if (req.method === "GET" && deviceAuditMatch) {
		if (!(await requireCapability(req, res, "devices.manage"))) return true;
		const device = listLinkedDevices({ includeArchived: true }).find((row) => row.id === deviceAuditMatch[1]);
		if (!device) return sendJson(res, 404, { error: "device_not_found" });
		return sendJson(res, 200, { device: { id: device.id, status: device.status }, audit: listDeviceAudit({ deviceId: device.id }) });
	}

	if (req.method === "POST" && pathname === "/api/device-links/devices/self/disconnect") {
		const credential = deviceCredential(req);
		if (!credential) return sendJson(res, 401, { error: "invalid_device_credential" });
		const body = await readJson(req, res);
		if (!body) return true;
		if (Object.keys(body).length !== 0) return sendJson(res, 422, { error: "validation_failed", errors: [{ field: "_", code: "object.unknown", message: "Disconnect does not accept a payload" }] });
		if (!verifyDisconnectProof(req, body, credential)) return sendJson(res, 401, { error: "invalid_device_proof" });
		try {
			const result = disconnectLinkedDevice({ deviceId: credential.deviceId, secretHash: hashToken(credential.secret) });
			return sendJson(res, 200, {
				device: { id: result.device.id, status: result.device.status },
				idempotent: result.idempotent,
			});
		} catch (err) {
			if (deviceLinkDbError(res, err)) return true;
			throw err;
		}
	}

	const revokeMatch = pathname.match(/^\/api\/device-links\/devices\/([^/]+)\/revoke$/);
	if (req.method === "POST" && revokeMatch) {
		const user = await requireCapability(req, res, "devices.manage");
		if (!user) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		try {
			const device = revokeLinkedDevice({ deviceId: revokeMatch[1], actorUserId: user.id, reason: typeof body.reason === "string" ? body.reason.slice(0, 500) : null });
			return sendJson(res, 200, { device });
		} catch (err) {
			if (deviceLinkDbError(res, err)) return true;
			throw err;
		}
	}

	// Rotation is deliberately device-authenticated: a dashboard session alone
	// never receives the replacement secret.
	const rotateMatch = pathname.match(/^\/api\/device-links\/devices\/([^/]+)\/rotate$/);
	if (req.method === "POST" && rotateMatch) {
		const credential = deviceCredential(req);
		if (!credential || credential.deviceId !== rotateMatch[1]) return sendJson(res, 401, { error: "invalid_device_credential" });
		const active = authenticateDevice({ deviceId: credential.deviceId, secretHash: hashToken(credential.secret) });
		if (!active) return sendJson(res, 401, { error: "invalid_device_credential" });
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("device_link.rotate", body);
		if (!v.ok) return sendJson(res, 422, { error: "validation_failed", errors: v.errors });
		const replacementSecret = randomTokenBytes().toString("base64url");
		try {
			const device = rotateDeviceCredential({
				deviceId: credential.deviceId,
				currentSecretHash: hashToken(credential.secret),
				newSecretHash: hashToken(replacementSecret),
			});
			return sendJson(res, 201, { device: { id: device.id, status: device.status, credential_version: device.credentialVersion }, device_secret: replacementSecret });
		} catch (err) {
			if (deviceLinkDbError(res, err)) return true;
			throw err;
		}
	}
	return false;
}

const SERVER_CATALOGS = {
	templates: {
		listKey: "templates",
		itemKey: "template",
		permissions: {
			read: "templates.read",
			create: "templates.create",
			edit: "templates.edit",
			delete: "templates.delete",
			import: "templates.import",
			export: "templates.export",
		},
		validateCreate: "catalog.template.create",
		validateUpdate: "catalog.template.update",
		validateImport: "catalog.templates.import",
		list: listTemplates,
		get: getTemplate,
		create: createTemplate,
		update: updateTemplate,
		remove: deleteTemplate,
		bundle: catalogTemplateBundle,
		// Any version 1 or 2 bundle, with its embedded pipelines (db.mjs importTemplateBundle).
		importBundle: importTemplateBundle,
		exportName: "templates-export.json",
		itemExportName: (id) => `template-${id}.json`,
	},
	tcps: {
		listKey: "tcps",
		itemKey: "tcp",
		permissions: {
			read: "tcp-tools.read",
			create: "tcp-tools.create",
			edit: "tcp-tools.edit",
			delete: "tcp-tools.delete",
			import: "tcp-tools.import",
			export: "tcp-tools.export",
		},
		validateCreate: "catalog.tcp.create",
		validateUpdate: "catalog.tcp.update",
		validateImport: "catalog.tcps.import",
		list: listTcps,
		get: getTcp,
		create: createTcp,
		update: updateTcp,
		remove: deleteTcp,
		bundle: catalogTcpBundle,
		importItems(value) {
			const items = Array.isArray(value) ? value : value.tcps ? value.tcps : [value];
			return items.map((item) => createTcp({ name: item.name, tags: item.tags, tools: item.tools }));
		},
		exportName: "tcps-export.json",
		itemExportName: (id) => `tcp-${id}.json`,
	},
	"resource-sets": {
		listKey: "resourceSets",
		itemKey: "resourceSet",
		permissions: {
			read: "rci.read",
			create: "rci.create",
			edit: "rci.edit",
			delete: "rci.delete",
			import: "rci.import",
			export: "rci.export",
		},
		validateCreate: "catalog.resource_set.create",
		validateUpdate: "catalog.resource_set.update",
		validateImport: "catalog.resource_sets.import",
		list: listResourceSets,
		get: getResourceSet,
		create: createResourceSet,
		update: updateResourceSet,
		remove: deleteResourceSet,
		bundle: catalogResourceSetBundle,
		importItems(value) {
			const items = Array.isArray(value) ? value : value.resourceSets ? value.resourceSets : [value];
			return items.map((item) => createResourceSet({ name: item.name, tags: item.tags, resources: item.resources }));
		},
		exportName: "resource-sets-export.json",
		itemExportName: (id) => `resource-set-${id}.json`,
	},
};

function catalogAttachment(filename) {
	return { "content-disposition": `attachment; filename="${filename}"` };
}

/**
 * The status of a template catalog request whose body is invalid: 422 as for any
 * invalid field, but 400 when every error is an effort's (efforts.mjs), which the
 * remote requests refuse with 400 too.
 */
function catalogValidationStatus(errors) {
	return errors.length > 0 && errors.every((e) => e.code === "effort") ? 400 : 422;
}

function sendCatalogMutationError(res, err) {
	if (err.statusCode === 422) {
		sendJson(res, 422, {
			error: err.code,
			...(err.roleId ? { roleId: err.roleId } : {}),
			...(err.errors ? { errors: err.errors } : {}),
		});
		return true;
	}
	return false;
}

/**
 * Answers a template bundle import with `201 { templates, pipelines, warnings }`.
 * `templates` is the list the route has always returned. Each `pipelines[]` entry is
 * `{ ref, action, pipeline }` as the hub answers it: `action` is `created` (no sync
 * roles yet) or `reused`, and `pipeline` is the local row. An unreadable bundle is
 * `400 { error }`, and an invalid embedded pipeline is `400 invalid_pipeline` with
 * `errors`. A template that does not pass the normal checks is `422`, and nothing is
 * written by any of them.
 */
function sendBundleImport(res, spec, value) {
	let result;
	try {
		result = spec.importBundle(value);
	} catch (err) {
		if (err instanceof TemplateBundleError) return sendJson(res, 400, { error: err.code });
		if (sendPipelineStoreError(res, err)) return true;
		if (sendCatalogMutationError(res, err)) return true;
		throw err;
	}
	return sendJson(res, 201, {
		[spec.listKey]: result.templates,
		pipelines: result.pipelines.map((p) => ({ ref: p.ref, action: p.action, pipeline: getPipeline(p.pipelineId) })),
		warnings: result.warnings,
	});
}

async function handleCatalogSyncRolesRoute(req, res) {
	if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
	if (!(await requireAnyCapability(req, res, ["templates.edit", "tcp-tools.edit", "rci.edit"]))) return true;
	return sendJson(res, 200, {
		roles: listRoles().map((role) => ({ id: role.id, name: role.name })),
	});
}

/**
 * `GET /api/pricing/estimate?templateId=&agent=&model=&steps=`: what a run is
 * likely to cost, from completed history (see estimates.mjs). `steps` scales
 * the result by steps / median historical steps when both are known.
 */
async function handlePricingEstimateRoute(req, res) {
	if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
	if (!(await requireCapability(req, res, "pricing.read"))) return true;
	const query = Object.fromEntries(new URL(req.url, "http://x").searchParams);
	const v = validate("pricing.estimate_query", query);
	if (!v.ok) return sendJson(res, 422, { errors: v.errors });
	return sendJson(res, 200, estimate(estimateHistory(), v.value));
}

/**
 * `/api/settings/pricing`: the per-organization price table. Cost itself is
 * computed at read time (db.mjs), so none of these writes touch events.
 */
async function handlePricingRoute(req, res, pathname) {
	const match = pathname.match(/^\/api\/settings\/pricing(?:\/([^/]+))?$/);
	if (!match) return false;
	const part = match[1];

	if (!part) {
		if (req.method === "GET") {
			if (!(await requireCapability(req, res, "pricing.read"))) return true;
			return sendJson(res, 200, { rules: listPricingRules(), unpriced: unpricedUsage() });
		}
		if (req.method === "POST") {
			if (!(await requireCapability(req, res, "pricing.edit"))) return true;
			const body = await readJson(req, res);
			if (!body) return true;
			const v = validate("pricing.rule", body);
			if (!v.ok) return sendJson(res, 422, { errors: v.errors });
			try {
				return sendJson(res, 201, { rule: createPricingRule(v.value) });
			} catch (err) {
				if (err.code === "duplicate_rule") return sendJson(res, 409, { error: "duplicate_rule" });
				throw err;
			}
		}
		return sendJson(res, 405, { error: "method not allowed" });
	}

	if (part === "export") {
		if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
		if (!(await requireCapability(req, res, "pricing.export"))) return true;
		const rules = listPricingRules().map(({ id, createdAt, updatedAt, ...rule }) => rule);
		return sendJson(res, 200, { kind: "target.pricing", rules }, catalogAttachment("pricing-export.json"));
	}

	if (part === "import") {
		if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
		if (!(await requireCapability(req, res, "pricing.import"))) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("pricing.import", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		importPricingRules(v.value.rules, v.value.mode);
		return sendJson(res, 201, { rules: listPricingRules() });
	}

	const id = /^\d+$/.test(part) ? Number(part) : null;
	if (req.method === "PUT" || req.method === "PATCH") {
		if (!(await requireCapability(req, res, "pricing.edit"))) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		const existing = id == null ? null : getPricingRule(id);
		if (!existing) return sendJson(res, 404, { error: "not_found" });
		// PATCH sends only the changed fields; PUT is validated as given.
		const merged = req.method === "PATCH" ? { ...existing, ...body } : body;
		const v = validate("pricing.rule", merged);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		try {
			return sendJson(res, 200, { rule: updatePricingRule(id, v.value) });
		} catch (err) {
			if (err.code === "duplicate_rule") return sendJson(res, 409, { error: "duplicate_rule" });
			throw err;
		}
	}
	if (req.method === "DELETE") {
		if (!(await requireCapability(req, res, "pricing.edit"))) return true;
		if (id == null || !deletePricingRule(id)) return sendJson(res, 404, { error: "not_found" });
		return sendJson(res, 200, { ok: true });
	}
	return sendJson(res, 405, { error: "method not allowed" });
}

/**
 * `/api/settings/otel`: the per-organization OTLP export destination. Header
 * values are encrypted at rest and never returned: a GET shows header names and
 * the last 4 characters only. Everything is scoped to the current organization.
 */
const OTEL_DEFAULTS = Object.freeze({
	enabled: false,
	endpoint: "",
	headers: [],
	signals: ["traces", "metrics"],
	sendContent: true, // default for an organization that never saved a config; stored values are never changed
	metricsTemporality: "cumulative", // same semantics as sendContent; an existing row keeps its stored value ("delta" for rows saved before the field existed)
	langfuseAttrs: false,
	enabledAt: null,
	lastOkAt: null,
	lastError: null,
	updatedAt: null,
});

function otelSettingsBody() {
	const config = { ...OTEL_DEFAULTS, ...(getOtelConfig() ?? {}) };
	const { enabledAt, lastOkAt, lastError, ...settings } = config;
	return {
		organization: currentOrganization(),
		config: settings,
		secretsAvailable: secretsAvailable(),
		allowPrivateEndpoints: allowPrivateEndpoints(),
		status: { enabled: config.enabled, enabledAt, lastOkAt, lastError, outbox: otelOutboxCounts() },
	};
}

function sendOtelEndpointError(res, check) {
	return sendJson(res, 422, { error: check.code, message: check.message });
}

async function handleOtelRoute(req, res, pathname) {
	const match = pathname.match(/^\/api\/settings\/otel(?:\/(test))?$/);
	if (!match) return false;

	if (match[1] === "test") {
		if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
		if (!(await requireCapability(req, res, "telemetry.write"))) return true;
		const config = getOtelConfig({ includeSecrets: true });
		if (!config?.endpoint) return sendJson(res, 409, { error: "not_configured", message: "Save an endpoint before testing" });
		const storedHeaders = getOtelConfig().headers.length;
		if (Object.keys(config.headers).length < storedHeaders) {
			return sendJson(res, 409, { error: "secrets_unavailable", message: "Stored headers cannot be decrypted with the configured key" });
		}
		const check = await validateOtelEndpoint(config.endpoint);
		if (!check.ok) return sendOtelEndpointError(res, check);
		const payloads = buildTestPayloads({ orgId: currentOrgId(), temporality: config.metricsTemporality });
		let failure = null;
		let status = null;
		for (const signal of config.signals) {
			const sent = await sendOtlp({
				endpoint: check.url,
				signal,
				body: payloads[signal],
				headers: config.headers,
				maxAttempts: 1,
				timeoutMs: 8_000,
				fetchImpl: noRedirectFetch,
			});
			status = sent.status;
			if (!sent.ok) {
				failure = `${signal}: ${sent.error}`;
				break;
			}
		}
		return sendJson(res, 200, { ok: failure === null, status, error: failure });
	}

	if (req.method === "GET") {
		if (!(await requireCapability(req, res, "telemetry.read"))) return true;
		return sendJson(res, 200, otelSettingsBody());
	}
	if (req.method === "PUT") {
		if (!(await requireCapability(req, res, "telemetry.write"))) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("otel.settings", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		const input = v.value;
		const writesSecret = Object.values(input.headers ?? {}).some((value) => typeof value === "string" && value !== "");
		if (!secretsAvailable() && (input.enabled === true || writesSecret || (input.enabled === undefined && getOtelConfig()?.enabled))) {
			return sendJson(res, 409, {
				error: "secrets_unavailable",
				message: "TARGET_SECRETS_KEY is not configured; the exporter cannot be enabled and credentials cannot be saved",
			});
		}
		if (input.endpoint) {
			const check = await validateOtelEndpoint(input.endpoint);
			if (!check.ok) return sendOtelEndpointError(res, check);
		}
		try {
			saveOtelConfig(input);
		} catch (err) {
			if (err.code === "header_value_required") return sendJson(res, 422, { error: err.code, message: err.message });
			if (err.code === "secrets_unavailable") return sendJson(res, 409, { error: err.code, message: "TARGET_SECRETS_KEY is not configured" });
			throw err;
		}
		return sendJson(res, 200, otelSettingsBody());
	}
	if (req.method === "DELETE") {
		if (!(await requireCapability(req, res, "telemetry.write"))) return true;
		deleteOtelConfig();
		return sendJson(res, 200, { ok: true });
	}
	return sendJson(res, 405, { error: "method not allowed" });
}

async function handleCatalogRoute(req, res, pathname) {
	const match = pathname.match(/^\/api\/(templates|tcps|resource-sets)(?:\/([^/]+))?(?:\/([^/]+))?$/);
	if (!match) return false;
	const [, domain, part, tail] = match;
	const spec = SERVER_CATALOGS[domain];
	if (!spec) return false;
	if (tail && tail !== "export") return sendJson(res, 404, { error: "not_found" });

	if (part === "export" && !tail) {
		if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
		if (!(await requireCapability(req, res, spec.permissions.export))) return true;
		return sendJson(res, 200, spec.bundle(spec.list()), catalogAttachment(spec.exportName));
	}

	if (part === "import" && !tail) {
		if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
		if (!(await requireCapability(req, res, spec.permissions.import))) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate(spec.validateImport, body);
		if (!v.ok) {
			// A bundle from a newer version gets the hub's answer, not a list of shape errors.
			if (v.errors.some((e) => e.code === "unsupported_schema_version")) {
				return sendJson(res, 400, { error: "unsupported_schema_version" });
			}
			return sendJson(res, catalogValidationStatus(v.errors), { errors: v.errors });
		}
		if (spec.importBundle) return sendBundleImport(res, spec, v.value);
		const created = spec.importItems(v.value);
		return sendJson(res, 201, { [spec.listKey]: created });
	}

	if (part && tail === "export") {
		if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
		if (!(await requireCapability(req, res, spec.permissions.export))) return true;
		const item = spec.get(part);
		if (!item) return sendJson(res, 404, { error: "not_found" });
		return sendJson(res, 200, spec.bundle([item]), catalogAttachment(spec.itemExportName(part)));
	}

	if (part && !tail) {
		if (req.method === "GET") {
			if (!(await requireCapability(req, res, spec.permissions.read))) return true;
			const item = spec.get(part);
			if (!item) return sendJson(res, 404, { error: "not_found" });
			return sendJson(res, 200, { [spec.itemKey]: item });
		}
		if (req.method === "PATCH") {
			if (!(await requireCapability(req, res, spec.permissions.edit))) return true;
			const body = await readJson(req, res);
			if (!body) return true;
			const v = validate(spec.validateUpdate, body);
			if (!v.ok) return sendJson(res, catalogValidationStatus(v.errors), { errors: v.errors });
			try {
				const item = spec.update(part, v.value);
				if (!item) return sendJson(res, 404, { error: "not_found" });
				return sendJson(res, 200, { [spec.itemKey]: item });
			} catch (err) {
				if (sendCatalogMutationError(res, err)) return true;
				throw err;
			}
		}
		if (req.method === "DELETE") {
			if (!(await requireCapability(req, res, spec.permissions.delete))) return true;
			if (!spec.remove(part)) return sendJson(res, 404, { error: "not_found" });
			return sendJson(res, 200, { ok: true });
		}
		return sendJson(res, 405, { error: "method not allowed" });
	}

	if (!part) {
		if (req.method === "GET") {
			if (!(await requireCapability(req, res, spec.permissions.read))) return true;
			return sendJson(res, 200, { [spec.listKey]: spec.list() });
		}
		if (req.method === "POST") {
			if (!(await requireCapability(req, res, spec.permissions.create))) return true;
			const body = await readJson(req, res);
			if (!body) return true;
			const v = validate(spec.validateCreate, body);
			if (!v.ok) return sendJson(res, catalogValidationStatus(v.errors), { errors: v.errors });
			try {
				return sendJson(res, 201, { [spec.itemKey]: spec.create(v.value) });
			} catch (err) {
				if (sendCatalogMutationError(res, err)) return true;
				throw err;
			}
		}
		return sendJson(res, 405, { error: "method not allowed" });
	}

	return sendJson(res, 404, { error: "not_found" });
}

// Pipelines (docs/pipelines.md, "HTTP API"). Gated by the client.pipelines.*
// catalogue IDs. Reads need any of them, since the catalogue has no read ID of
// its own. Validation is the same parser the hub runs; invalid YAML is 400.
const PIPELINE_READ_PERMISSIONS = [
	"client.pipelines.create",
	"client.pipelines.edit",
	"client.pipelines.delete",
	"client.pipelines.import",
	"client.pipelines.export",
	"client.pipelines.sync",
];

/** Maps a pipeline store refusal to its HTTP answer. Returns false for anything else. */
function sendPipelineStoreError(res, err) {
	if (!(err instanceof PipelineStoreError)) return false;
	if (err.code === "invalid_pipeline") {
		const body = { error: "invalid_pipeline", errors: err.errors };
		if (err.index !== null) body.index = err.index;
		sendJson(res, 400, body);
		return true;
	}
	if (err.code === "in_use") {
		sendJson(res, 409, { error: "in_use", templates: err.templates });
		return true;
	}
	return false;
}

async function handlePipelineRoute(req, res, pathname) {
	const match = pathname.match(/^\/api\/pipelines(?:\/([^/]+))?(?:\/(export))?$/);
	if (!match) return false;
	const [, part, tail] = match;

	if (part === "validate" && !tail) {
		if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
		if (!(await requireAnyCapability(req, res, ["client.pipelines.create", "client.pipelines.edit"]))) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		if (typeof body.source !== "string") {
			return sendJson(res, 422, { errors: [{ path: "source", message: "source is required" }] });
		}
		const result = parsePipeline(body.source);
		if (!result.ok) return sendJson(res, 200, { ok: false, errors: result.errors });
		// `inputs` are the declared inputs, so a template's command step can show one field each.
		const inputs = Object.entries(result.pipeline.inputs).map(([name, spec]) => ({
			name,
			required: spec.required === true,
			default: spec.default ?? null,
		}));
		return sendJson(res, 200, { ok: true, name: result.pipeline.name, inputs, errors: [] });
	}

	if (part === "import" && !tail) {
		if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
		if (!(await requireCapability(req, res, "client.pipelines.import"))) return true;
		const body = await readJson(req, res);
		if (!body) return true;
		const v = validate("catalog.pipelines.import", body);
		if (!v.ok) return sendJson(res, 422, { errors: v.errors });
		const items = Array.isArray(v.value) ? v.value : v.value.pipelines ? v.value.pipelines : [v.value];
		try {
			// `pipelines` keeps its shape for existing callers and lists every entry, reused ones
			// included. `results` says, per entry in the same order, whether the row was `created` or `reused`.
			const results = importPipelines(items);
			return sendJson(res, 201, {
				pipelines: results.map((r) => r.pipeline),
				results: results.map((r) => ({ action: r.action, pipeline: r.pipeline })),
			});
		} catch (err) {
			if (sendPipelineStoreError(res, err)) return true;
			if (sendCatalogMutationError(res, err)) return true;
			throw err;
		}
	}

	if (part === "export" && !tail) {
		if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
		if (!(await requireCapability(req, res, "client.pipelines.export"))) return true;
		return sendJson(res, 200, catalogPipelineBundle(listPipelines()), catalogAttachment("pipelines-export.json"));
	}

	if (part && tail === "export") {
		if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
		if (!(await requireCapability(req, res, "client.pipelines.export"))) return true;
		const item = getPipeline(part);
		if (!item) return sendJson(res, 404, { error: "not_found" });
		return sendJson(res, 200, catalogPipelineBundle([item]), catalogAttachment(`pipeline-${part}.json`));
	}

	if (part && !tail) {
		if (req.method === "GET") {
			if (!(await requireAnyCapability(req, res, PIPELINE_READ_PERMISSIONS))) return true;
			const item = getPipeline(part);
			if (!item) return sendJson(res, 404, { error: "not_found" });
			return sendJson(res, 200, { pipeline: item });
		}
		if (req.method === "PATCH") {
			if (!(await requireCapability(req, res, "client.pipelines.edit"))) return true;
			const body = await readJson(req, res);
			if (!body) return true;
			const v = validate("catalog.pipeline.update", body);
			if (!v.ok) return sendJson(res, 422, { errors: v.errors });
			try {
				const item = updatePipeline(part, v.value);
				if (!item) return sendJson(res, 404, { error: "not_found" });
				return sendJson(res, 200, { pipeline: item });
			} catch (err) {
				if (sendPipelineStoreError(res, err)) return true;
				if (sendCatalogMutationError(res, err)) return true;
				throw err;
			}
		}
		if (req.method === "DELETE") {
			if (!(await requireCapability(req, res, "client.pipelines.delete"))) return true;
			try {
				if (!deletePipeline(part)) return sendJson(res, 404, { error: "not_found" });
				return sendJson(res, 200, { ok: true });
			} catch (err) {
				if (sendPipelineStoreError(res, err)) return true;
				throw err;
			}
		}
		return sendJson(res, 405, { error: "method not allowed" });
	}

	if (!part) {
		if (req.method === "GET") {
			if (!(await requireAnyCapability(req, res, PIPELINE_READ_PERMISSIONS))) return true;
			return sendJson(res, 200, { pipelines: listPipelines() });
		}
		if (req.method === "POST") {
			if (!(await requireCapability(req, res, "client.pipelines.create"))) return true;
			const body = await readJson(req, res);
			if (!body) return true;
			const v = validate("catalog.pipeline.create", body);
			if (!v.ok) return sendJson(res, 422, { errors: v.errors });
			try {
				return sendJson(res, 201, { pipeline: createPipeline(v.value) });
			} catch (err) {
				if (sendPipelineStoreError(res, err)) return true;
				if (sendCatalogMutationError(res, err)) return true;
				throw err;
			}
		}
		return sendJson(res, 405, { error: "method not allowed" });
	}

	return sendJson(res, 404, { error: "not_found" });
}

/** A request that raced an org delete gets 401, never a 500 or a re-created DB file. */
function sendOrgGoneError(res, err) {
	if (err?.code !== "org_deleted" && err?.code !== "unknown_organization") return false;
	if (!res.headersSent) sendJson(res, 401, { error: "unauthorized" });
	return true;
}

const server = createServer(async (req, res) => {
	try {
		const url = new URL(req.url, `http://${req.headers.host ?? HOST}`);
		const { pathname } = url;
		// The public page and its files are answered before any organization is resolved,
		// so no cookie can turn them into a JSON error. With the page off they do not exist.
		const landing = landingOn();
		if (pathname.startsWith(LANDING_ASSET_PREFIX)) {
			if (!landing || req.method !== "GET") return sendJson(res, 404, { error: "not found" });
			return void (await serveLandingAsset(res, pathname));
		}
		if (pathname === "/api/access-requests") {
			if (!landing) return sendJson(res, 404, { error: "not found" });
			if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
			// The access form (landing/access-request.mjs): no organization, no database, no activity cache.
			return void (await handleAccessRequest(req, res));
		}
		if (req.method === "GET" && pathname === "/") {
			// "/" is never cacheable: the page's answer and the dashboard's answer alike, with the page on or off.
			if (landing) return void (await serveLandingRoot(req, res, url));
			return void (await serveStatic(res, "/", { "cache-control": "no-store" }));
		}
		// The dashboard's own files and routes (/, /login, /setup, /reset, /link/device/x, the Google
		// file) need no organization: a cookie of a removed organization or user must not turn them
		// into a JSON error. The API and /health keep their checks.
		if (req.method === "GET" && !pathname.startsWith("/api/") && pathname !== "/health") {
			return void (await serveStatic(res, pathname));
		}
		const orgId = await resolveRequestOrg(req, res, pathname);
		if (orgId == null) return;
		await runWithOrg(orgId, async () => {
		try {
		if (req.method !== "GET" && req.method !== "HEAD") {
			// A write can change what the activity endpoints answer. Bump the org's data
			// version before the write (nothing cached before it survives) and again when
			// the response is done (nothing computed while the write was in flight survives).
			activityCache.bumpDataVersion(orgId);
			res.once("finish", () => activityCache.bumpDataVersion(orgId));
		}
		if (req.method === "POST" && pathname === "/ingest") return void (await handleIngest(req, res));
		if (req.method === "GET" && pathname === "/health") return sendJson(res, 200, { ok: true });

		if (pathname.startsWith("/api/auth/")) {
			const handled = await handleAuthRoute(req, res, pathname, url);
			if (handled !== false) return;
		}

		if (pathname.startsWith("/api/device-links/")) {
			const handled = await handleDeviceLinkRoute(req, res, pathname, url);
			if (handled !== false) return;
		}

		if (pathname.startsWith("/api/sync/")) {
			const handled = await handleSyncRoute(req, res, pathname, url);
			if (handled !== false) return;
		}

		if (pathname.startsWith("/api/") && !AUTH_DISABLED) {
			const user = await requireAuth(req, res);
			if (!user) return;
		}

		if (pathname.startsWith("/api/platform/")) {
			const handled = await handlePlatformRoute(req, res, pathname);
			if (handled !== false) return;
		}

		if (pathname.startsWith("/api/sync/")) {
			const handled = await handleOperatorSyncRoute(req, res, pathname, url);
			if (handled !== false) return;
		}

		if (pathname === "/api/catalog/sync-roles") {
			const handled = await handleCatalogSyncRolesRoute(req, res);
			if (handled !== false) return;
		}

		if (pathname === "/api/pricing/estimate") {
			const handled = await handlePricingEstimateRoute(req, res);
			if (handled !== false) return;
		}

		if (pathname.startsWith("/api/settings/pricing")) {
			const handled = await handlePricingRoute(req, res, pathname);
			if (handled !== false) return;
		}

		if (pathname.startsWith("/api/settings/otel")) {
			const handled = await handleOtelRoute(req, res, pathname);
			if (handled !== false) return;
		}

		if (pathname.startsWith("/api/templates") || pathname.startsWith("/api/tcps") || pathname.startsWith("/api/resource-sets")) {
			const handled = await handleCatalogRoute(req, res, pathname);
			if (handled !== false) return;
		}

		if (pathname === "/api/pipelines" || pathname.startsWith("/api/pipelines/")) {
			const handled = await handlePipelineRoute(req, res, pathname);
			if (handled !== false) return;
		}

		const filters = {
			kind: url.searchParams.get("kind"),
			instanceId: url.searchParams.get("instance"),
			workflowId: url.searchParams.get("workflow"),
			user: url.searchParams.get("user"),
			agent: url.searchParams.get("agent"),
			sandbox: url.searchParams.get("sandbox"),
			from: url.searchParams.get("from"),
			to: url.searchParams.get("to"),
		};

		if (req.method === "GET" && pathname === "/api/stats") {
			const scope = await requireActivityScope(req, res);
			if (!scope) return;
			return serveActivity(req, res, url, scope, activityRead("stats", { ...filters, ownerUserId: scope.ownerUserId }));
		}
		if (req.method === "GET" && pathname === "/api/instances") {
			const scope = await requireActivityScope(req, res);
			if (!scope) return;
			return serveActivity(req, res, url, scope, activityRead("listInstances", { ownerUserId: scope.ownerUserId }, (instances) => ({ instances })));
		}
		if (req.method === "GET" && pathname === "/api/users") {
			const scope = await requireActivityScope(req, res);
			if (!scope) return;
			return serveActivity(req, res, url, scope, activityRead("listUsers", { ownerUserId: scope.ownerUserId }, (users) => ({ users })));
		}
		if (req.method === "GET" && pathname === "/api/events") {
			const scope = await requireActivityScope(req, res);
			if (!scope) return;
			return serveActivity(req, res, url, scope, activityRead("recentEvents", {
				limit: Number.parseInt(url.searchParams.get("limit") ?? "100", 10),
				...filters,
				ownerUserId: scope.ownerUserId,
			}, (events) => ({ events })));
		}
		const listFilters = (({ instanceId, user, agent, sandbox, from, to }) => ({ instanceId, user, agent, sandbox, from, to }))(filters);

		if (req.method === "GET" && pathname === "/api/workflows") {
			const scope = await requireActivityScope(req, res);
			if (!scope) return;
			return serveActivity(req, res, url, scope, activityRead("listWorkflows", { ...listFilters, ...pageParams(url), ownerUserId: scope.ownerUserId }));
		}
		if (req.method === "GET" && pathname === "/api/workflows/names") {
			const scope = await requireActivityScope(req, res);
			if (!scope) return;
			return serveActivity(req, res, url, scope, activityRead("listWorkflowNames", { ...listFilters, ownerUserId: scope.ownerUserId }, (workflows) => ({ workflows })));
		}
		const workflowMatch = pathname.match(/^\/api\/workflows\/([A-Za-z0-9-]+)$/);
		if (req.method === "GET" && workflowMatch) {
			const scope = await requireActivityScope(req, res);
			if (!scope) return;
			return serveActivity(req, res, url, scope, async () => {
				const { value, reader } = await dashboardReader.read("workflowDetail", currentOrgDbPath(), { workflowId: workflowMatch[1], ownerUserId: scope.ownerUserId });
				if (!value) return { status: 404, payload: { error: "unknown_workflow" }, reader };
				return { status: 200, payload: value, reader };
			});
		}

		// Targets: read-only here, they are edited in the hub. Same scope as the workflows.
		if (req.method === "GET" && pathname === "/api/targets") {
			const scope = await requireActivityScope(req, res);
			if (!scope) return;
			return serveActivity(req, res, url, scope, activityRead("listTargets", { status: url.searchParams.get("status"), ownerUserId: scope.ownerUserId }, (targets) => ({ targets })));
		}
		const targetMatch = pathname.match(/^\/api\/targets\/([A-Za-z0-9_-]+)$/);
		if (req.method === "GET" && targetMatch) {
			const scope = await requireActivityScope(req, res);
			if (!scope) return;
			return serveActivity(req, res, url, scope, async () => {
				const { value, reader } = await dashboardReader.read("targetDetail", currentOrgDbPath(), { targetId: targetMatch[1], ownerUserId: scope.ownerUserId });
				if (!value) return { status: 404, payload: { error: "unknown_target" }, reader };
				return { status: 200, payload: { target: value }, reader };
			});
		}

		if (req.method === "GET") return void (await serveStatic(res, pathname));
		sendJson(res, 405, { error: "method not allowed" });
	} catch (err) {
		if (sendOrgGoneError(res, err)) return;
		log(`request error: ${String(err)}`);
		if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
	}
		});
	} catch (err) {
		if (sendOrgGoneError(res, err)) return;
		log(`request error: ${String(err)}`);
		if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
	}
});

/** Background OTLP exporter; the timer is unref'd and stops with the server. */
export const otelWorker = createOtelWorker({ log });
server.on("close", () => {
	void otelWorker.stop();
	dashboardReader.close();
	retention.stop();
});

async function start() {
	try {
		assertMultiOrgDeviceLinkingMode();
	} catch (err) {
		console.error(`[target-server] ${err.message}`);
		process.exit(1);
	}
	if (AUTH_DISABLED) {
		if (!isLoopbackHost(HOST)) {
			console.error("[target-server] TARGET_AUTH_DISABLED=1 is refused on a non-loopback bind");
			process.exit(1);
		}
		log("WARNING: TARGET_AUTH_DISABLED=1 — /api/* is unauthenticated");
	}
	await initMailer();
	// Opt-in dev convenience: a generated key file next to the DB, loopback binds only.
	if (process.env.TARGET_SECRETS_DEV_KEY === "1" && !process.env.TARGET_SECRETS_KEY) {
		if (initDevKey({ host: HOST, dbPath: defaultOrgDbPath() })) log("secrets:    using a generated dev key file (TARGET_SECRETS_DEV_KEY=1, loopback only)");
		else log("WARNING: TARGET_SECRETS_DEV_KEY=1 ignored on a non-loopback bind; set TARGET_SECRETS_KEY");
	}
	try {
		await runWithOrg(DEFAULT_ORG_ID, () => {
			backfillDefaultOrganization();
			migrateAllOrgDatabases();
			return assertBootGuards();
		});
		await bootstrapSuperuserFromEnv();
	} catch (err) {
		console.error(`[target-server] ${err.message}`);
		process.exit(1);
	}
	if (!server.listening) {
		server.listen(PORT, HOST, () => {
			log(`listening on http://${HOST}:${PORT}`);
			log(`dashboard:  http://${HOST}:${PORT}/`);
			log(`ingest:     POST http://${HOST}:${PORT}/ingest`);
			log(INGEST_TOKEN ? "ingest auth: Bearer token REQUIRED" : "ingest auth: open (set TARGET_INGEST_TOKEN to require one)");
			log(`mail:       ${mailTransportName()}`);
			if (otelWorker.start()) log("otel:       export worker running");
			retention.start();
			if (!dashboardIsBuilt()) log("WARNING: dashboard not built — run `npm run ui:install`");
			else if (dashboardIsStale()) log("WARNING: dashboard bundle is older than ui/ — run `npm run build`");
		});
	}
}

await start();

export { server, DEFAULT_ADMIN_EMAIL, DEFAULT_ADMIN_PASSWORD };
