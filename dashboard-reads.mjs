/**
 * The dashboard's activity reads, by name. The reader thread (dashboard-reader-worker.mjs)
 * and the main-thread fallback both run these same functions, so a worker read returns
 * exactly what a direct call returns. Arguments are plain objects: the caller passes the
 * same filter object it would pass to the db.mjs function.
 */
import * as db from "./db.mjs";

export const READ_OPS = Object.freeze({
	stats: (args) => db.stats(args),
	listInstances: (args) => db.listInstances(args),
	listUsers: (args) => db.listUsers(args),
	recentEvents: (args) => db.recentEvents(args),
	listWorkflows: (args) => db.listWorkflows(args),
	listWorkflowNames: (args) => db.listWorkflowNames(args),
	workflowDetail: (args) => db.workflowDetail(args.workflowId, { ownerUserId: args.ownerUserId }),
	listTargets: (args) => db.listTargets(args),
	targetDetail: (args) => db.targetDetail(args.targetId, { ownerUserId: args.ownerUserId }),
});
