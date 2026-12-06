'use strict';
// Role-based access (IAM-001). Server-side only: hiding a button is never the control.
const OPS = ['platform_admin', 'service_manager', 'agent', 'engineer', 'security_analyst'];            // work tickets
const STAFF_ALL = ['platform_admin', 'service_manager', 'contract_manager', 'agent', 'engineer', 'security_analyst', 'auditor',
  'management', 'bd_manager', 'bid_manager', 'technical_team', 'sde', 'finance', 'legal', 'dept_head', 'readonly', 'procurement'];

const CONTRACT_VIEW = ['platform_admin', 'service_manager', 'contract_manager', 'bd_manager', 'finance', 'legal', 'management', 'dept_head', 'auditor', 'readonly', 'procurement'];
const TENDER_VIEW = ['platform_admin', 'service_manager', 'contract_manager', 'bd_manager', 'bid_manager', 'technical_team', 'sde', 'finance', 'legal',
  'management', 'dept_head', 'auditor', 'readonly', 'procurement'];
const PIPELINE_VIEW = ['platform_admin', 'service_manager', 'contract_manager', 'bd_manager', 'bid_manager', 'management', 'dept_head', 'auditor', 'readonly'];

const TICKET_VIEW = ['platform_admin', 'service_manager', 'contract_manager', 'agent', 'engineer', 'security_analyst', 'auditor', 'management', 'readonly'];
const PROJECT_VIEW = ['platform_admin', 'service_manager', 'contract_manager', 'engineer', 'sde', 'technical_team', 'bd_manager', 'management', 'dept_head', 'auditor', 'readonly', 'procurement'];

const GRANTS = {
  'ticket.view': TICKET_VIEW,
  'ticket.work': OPS,
  'ticket.create_for_customer': OPS,
  'ticket.assign': OPS,
  'ticket.verify': ['platform_admin', 'service_manager', 'agent', 'security_analyst'],
  'ticket.sla_note': ['platform_admin', 'service_manager'],
  'security.view': ['platform_admin', 'security_analyst'],
  'customer.view': STAFF_ALL,
  'customer.manage': ['platform_admin', 'service_manager'],
  // asset register (1.24.0): those who work on customer equipment keep it up to date; managers and auditors read it
  'asset.view': ['platform_admin', 'service_manager', 'agent', 'engineer', 'security_analyst', 'contract_manager', 'technical_team', 'sde', 'procurement', 'management', 'dept_head', 'auditor', 'readonly'],
  'asset.manage': ['platform_admin', 'service_manager', 'agent', 'engineer', 'security_analyst', 'technical_team', 'procurement'],
  // problem and change management, service notices (1.25.0)
  'problem.view': [...TICKET_VIEW, 'technical_team', 'sde'],
  'problem.manage': [...OPS, 'technical_team'],
  'change.view': [...TICKET_VIEW, 'technical_team', 'sde', 'dept_head'],
  'change.manage': [...OPS, 'technical_team'],
  'notice.manage': ['platform_admin', 'service_manager', 'agent', 'security_analyst'],
  // 1.26.0: time on tickets, reply templates, automation rules
  'time.view_all': ['platform_admin', 'service_manager', 'management', 'finance', 'dept_head', 'auditor'],
  'template.manage': ['platform_admin', 'service_manager'],
  'automation.manage': ['platform_admin', 'service_manager'],
  'catalogue.manage': ['platform_admin', 'service_manager'],
  'sla.configure': ['platform_admin', 'contract_manager'],
  'engineer.assign': ['platform_admin', 'service_manager', 'contract_manager'],
  // Contracts register (CM-xxx)
  'contract.view': CONTRACT_VIEW,
  'contract.manage': ['platform_admin', 'service_manager', 'contract_manager'],
  'contract.finance': ['platform_admin', 'contract_manager', 'finance'],
  'contract.review': ['platform_admin', 'contract_manager', 'finance', 'legal', 'management', 'dept_head'],
  // Tender management (TM-xxx)
  'tender.view': TENDER_VIEW,
  'tender.manage': ['platform_admin', 'service_manager', 'contract_manager', 'bd_manager', 'bid_manager'],
  'tender.contribute': ['platform_admin', 'service_manager', 'contract_manager', 'bd_manager', 'bid_manager', 'technical_team', 'sde', 'finance', 'legal'],
  'tender.review': ['platform_admin', 'service_manager', 'management', 'dept_head', 'finance', 'technical_team', 'sde'],
  // Pipeline tracker (PT-xxx)
  'pipeline.view': PIPELINE_VIEW,
  'pipeline.manage': ['platform_admin', 'service_manager', 'contract_manager', 'bd_manager'],
  'pipeline.assign_sde': ['platform_admin', 'service_manager', 'bd_manager', 'dept_head'],
  'pipeline.support': ['platform_admin', 'sde', 'technical_team'],                       // sees only the opportunities assigned to them
  'pipeline.escalate': ['platform_admin', 'service_manager', 'contract_manager', 'bd_manager', 'dept_head'],           // flag a deal as needing leadership support
  // Quotes: priced quotations, usually for an opportunity. Approval before sending comes later.
  'quote.view': [...PIPELINE_VIEW, 'finance', 'procurement'],
  'quote.manage': ['platform_admin', 'service_manager', 'contract_manager', 'bd_manager', 'bid_manager'],
  'business.view': [...new Set([...CONTRACT_VIEW, ...TENDER_VIEW, ...PIPELINE_VIEW])],
  // Projects: delivery work. Managers run every project; team members update the tasks of projects they are on.
  'project.view': PROJECT_VIEW,
  'project.manage': ['platform_admin', 'service_manager', 'dept_head'],
  'project.contribute': ['platform_admin', 'service_manager', 'dept_head', 'engineer', 'sde', 'technical_team'],
  // Suppliers and contractors register, and purchase orders (LPOs). Approval of an LPO before it is issued comes later.
  'supplier.view': [...new Set([...PROJECT_VIEW, ...TENDER_VIEW, 'procurement', 'finance'])],
  'supplier.manage': ['platform_admin', 'procurement', 'service_manager', 'contract_manager', 'bid_manager', 'dept_head'],
  'lpo.view': ['platform_admin', 'procurement', 'finance', 'service_manager', 'management', 'dept_head', 'auditor', 'readonly'],
  'lpo.manage': ['platform_admin', 'procurement'],
  // Invoices to customers (1.27.0): finance raises and issues them and records payments; managers and auditors read them
  'invoice.view': ['platform_admin', 'finance', 'management', 'service_manager', 'contract_manager', 'dept_head', 'auditor', 'readonly'],
  'invoice.manage': ['platform_admin', 'finance'],
  // Operations Overview: the weekly executive page. Anyone who may see a part of it sees that part.
  'operations.view': [...new Set([...CONTRACT_VIEW, ...TENDER_VIEW, ...PIPELINE_VIEW, ...PROJECT_VIEW, ...TICKET_VIEW])],
  'operations.manage': ['platform_admin', 'service_manager', 'dept_head'],                                          // writes the weekly highlights
  // Knowledge Base: everyone on staff reads it; those who work tickets and the technical teams write; managers publish
  'kb.view': STAFF_ALL,
  'kb.write': [...OPS, 'technical_team', 'sde'],
  'kb.publish': ['platform_admin', 'service_manager'],
  'mail.view': ['platform_admin', 'service_manager', 'security_analyst'],
  'mail.manage': ['platform_admin'],
  'user.manage': ['platform_admin'],
  'settings.manage': ['platform_admin'],
  'audit.view': ['platform_admin', 'auditor'],
  // Service Desk reports are ticket data: for those who see tickets (until 1.28 every staff role could open them).
  // Finance reads the time report through time.view_all. Results per engineer are for managers.
  'report.view': TICKET_VIEW,
  'report.people': ['platform_admin', 'service_manager', 'contract_manager', 'management', 'dept_head', 'auditor'],
};

// What each permission allows, in plain words, by module (Administration, Roles and access).
const MODULES = [
  ['desk', 'Service Desk', [
    ['ticket.view', 'See tickets (the Security queue only with Security access)'], ['ticket.work', 'Work on tickets: reply, change status, log time'],
    ['ticket.create_for_customer', 'Raise tickets for customers'], ['ticket.assign', 'Assign tickets'], ['ticket.verify', 'Verify tickets from unknown senders'],
    ['ticket.sla_note', 'Add SLA notes'], ['security.view', 'See the Security queue and security tickets'], ['notice.manage', 'Publish service notices and major incidents'],
    ['time.view_all', "See everyone's timesheet"], ['template.manage', 'Share reply templates with the desk'], ['automation.manage', 'Manage automation rules'],
    ['report.view', 'Service Desk reports'], ['report.people', 'Reports per engineer (workload, satisfaction)'],
    ['kb.view', 'Read the Knowledge Base'], ['kb.write', 'Write Knowledge Base articles'], ['kb.publish', 'Publish Knowledge Base articles'],
  ]],
  ['itsm', 'Service Management', [
    ['problem.view', 'See problems'], ['problem.manage', 'Manage problems and known errors'], ['change.view', 'See changes'], ['change.manage', 'Manage changes'],
    ['asset.view', 'See equipment and licences'], ['asset.manage', 'Manage equipment and licences'],
    ['catalogue.manage', 'Manage the service catalogue'], ['sla.configure', 'Configure SLA policies'], ['engineer.assign', 'Assign execution engineers to services'],
  ]],
  ['customers', 'Customers & Sales', [
    ['customer.view', 'See customers'], ['customer.manage', 'Add and change customers'],
    ['contract.view', 'See contracts'], ['contract.manage', 'Manage contracts'], ['contract.finance', 'Contract payment schedules'], ['contract.review', 'Review contracts'],
    ['pipeline.view', 'See the whole pipeline'], ['pipeline.manage', 'Manage opportunities'], ['pipeline.assign_sde', 'Assign engineers to opportunities'],
    ['pipeline.support', 'Work on opportunities assigned to them'], ['pipeline.escalate', 'Escalate opportunities'],
    ['tender.view', 'See tenders'], ['tender.manage', 'Manage tenders'], ['tender.contribute', 'Contribute to tenders'], ['tender.review', 'Review tenders'],
    ['quote.view', 'See quotes'], ['quote.manage', 'Prepare quotes'], ['invoice.view', 'See invoices'], ['invoice.manage', 'Raise invoices and record payments'],
    ['business.view', 'Business detail on the Operations Overview'],
  ]],
  ['delivery', 'Projects & Procurement', [
    ['project.view', 'See projects'], ['project.manage', 'Manage every project'], ['project.contribute', 'Update tasks on projects they are on'],
    ['supplier.view', 'See suppliers and contractors'], ['supplier.manage', 'Manage suppliers and contractors'],
    ['lpo.view', 'See purchase orders'], ['lpo.manage', 'Raise purchase orders'],
  ]],
  ['admin', 'Overview and administration', [
    ['operations.view', 'Operations Overview'], ['operations.manage', 'Write the weekly highlights'],
    ['mail.view', 'See mailbox status'], ['mail.manage', 'Manage mailboxes and e-mail'], ['user.manage', 'Manage users and access'],
    ['settings.manage', 'Change settings'], ['audit.view', 'Read the audit log and access reviews'],
  ]],
];
const PERM_LABELS = Object.fromEntries(MODULES.flatMap(([, , list]) => list));

// Administration stays with administrators: these are never added to another role, and never taken from the platform administrator,
// so nobody can lock everyone out or hand themselves the keys.
const ADMIN_ONLY = ['user.manage', 'settings.manage', 'mail.manage'];
const LOCKED = { platform_admin: ['user.manage', 'settings.manage', 'mail.manage', 'audit.view'] };
// Changes an administrator should think twice about (shown with a warning)
const SENSITIVE = ['security.view', 'audit.view', 'invoice.manage', 'lpo.manage', 'contract.finance', 'automation.manage'];

// The administrator's changes to the defaults (role_permissions), refreshed from the database every 15 seconds and after each change.
let overrides = new Map(); // perm -> { add: Set(role), remove: Set(role) }
let loadedAt = 0;
function setOverrides(rows) {
  const m = new Map();
  for (const r of rows) {
    if (!GRANTS[r.perm] || !STAFF_ALL.includes(r.role)) continue;
    if (r.granted && ADMIN_ONLY.includes(r.perm) && r.role !== 'platform_admin') continue;
    if (!r.granted && (LOCKED[r.role] || []).includes(r.perm)) continue;
    const o = m.get(r.perm) || { add: new Set(), remove: new Set() };
    (r.granted ? o.add : o.remove).add(r.role);
    m.set(r.perm, o);
  }
  overrides = m; loadedAt = Date.now();
}
async function refresh(db, force = false) {
  if (!force && Date.now() - loadedAt < 15000) return;
  try { setOverrides((await db.query('select role, perm, granted from role_permissions')).rows); } catch (e) { if (e.code !== '42P01') throw e; loadedAt = Date.now(); }
}
/** Roles that have a permission now (defaults plus the administrator's changes). */
function rolesFor(perm) {
  const base = GRANTS[perm]; if (!base) return [];
  const o = overrides.get(perm);
  if (!o) return base;
  return [...new Set([...base.filter((r) => !o.remove.has(r)), ...o.add])];
}
/** A person's roles: the main role, and for staff the additional ones. */
function rolesOf(user) {
  if (!user) return [];
  const extra = user.kind === 'staff' && Array.isArray(user.extra_roles) ? user.extra_roles.filter((r) => STAFF_ALL.includes(r)) : [];
  return [user.role, ...extra];
}

function can(user, perm) {
  if (!user || !GRANTS[perm]) return false;
  const have = rolesFor(perm);
  return rolesOf(user).some((r) => have.includes(r));
}
/** True when any of the person's roles is in the list (approver roles, roles that must use two-step verification...). */
const hasRole = (user, list) => rolesOf(user).some((r) => (list || []).includes(r));

const ROLE_LABELS = {
  platform_admin: 'Platform administrator', service_manager: 'Service delivery manager',
  contract_manager: 'Contract / SLA manager', agent: 'Service desk agent (L1)',
  engineer: 'Specialist engineer (L2/L3)', security_analyst: 'NOC / SOC analyst', auditor: 'Auditor',
  management: 'Management / executive', bd_manager: 'Business development manager', bid_manager: 'Tender / bid manager',
  technical_team: 'Technical team member', sde: 'Service delivery engineer', finance: 'Finance team',
  legal: 'Legal / compliance', dept_head: 'Department head', readonly: 'Read-only viewer', procurement: 'Procurement officer',
  customer_admin: 'Customer IT administrator', customer_user: 'Customer user',
};
const STAFF_ROLES = STAFF_ALL;
const ROLE_DESCRIPTIONS = {
  platform_admin: 'Runs the system: users, access, settings, e-mail. Sees everything.',
  service_manager: 'Runs the service desk and service delivery: tickets, SLAs, customers, problems, changes, projects.',
  contract_manager: 'Contracts and SLAs, with sight of tickets, quotes and invoices.',
  agent: 'First line: takes tickets in, verifies senders, works and resolves tickets.',
  engineer: 'Second and third line: works tickets, problems and changes; updates project tasks.',
  security_analyst: 'NOC/SOC: everything an agent does, plus the Security queue.',
  auditor: 'Reads almost everything, changes nothing; reads the audit log and access reviews.',
  management: 'Executives: reads the business, approves; changes little.',
  bd_manager: 'Business development: pipeline, quotes, tenders, contracts.',
  bid_manager: 'Tenders and quotes.',
  technical_team: 'Technical input to tenders, opportunities, projects, problems and changes.',
  sde: 'Service delivery engineer: opportunities assigned to them, tenders, project tasks.',
  finance: 'Invoices and payments, contract finances, approvals, timesheets.',
  legal: 'Contracts and tenders: review and compliance.',
  dept_head: 'Department head: projects, reviews, approvals, the weekly highlights.',
  readonly: 'Reads, never changes.',
  procurement: 'Suppliers and contractors, purchase orders.',
};
const CUSTOMER_ROLES = ['customer_admin', 'customer_user'];

/**
 * SQL condition limiting which tickets a user may see (NFR-001, CUS-006, SEC-006).
 * Pushes its parameters onto `params`. Customers can never see another customer's rows; ordinary customer users
 * see only tickets they raised. Staff without security access never see the security queue.
 */
function ticketVisibility(user, params, alias = 't') {
  if (!Array.isArray(params)) throw new Error('ticketVisibility needs the parameter list (use staffTicketFilter on staff-only pages)');
  if (user.kind === 'customer') {
    params.push(user.customer_id);
    let sql = `${alias}.customer_id = $${params.length}`;
    if (user.role !== 'customer_admin') {
      params.push(user.id);
      sql += ` and ${alias}.requester_id = $${params.length}`;
    }
    return sql;
  }
  return can(user, 'security.view') ? 'true' : `${alias}.queue <> 'security'`;
}

/**
 * For staff pages that list tickets next to something else (a problem, a change, an asset, time, a notice): which tickets may be named.
 * Nothing for a role without ticket.view (1.28.7, review S1); the Security queue only with security.view. Needs no parameters.
 */
function staffTicketFilter(user, alias = 't') {
  if (!user || user.kind !== 'staff' || !can(user, 'ticket.view')) return 'false';
  return can(user, 'security.view') ? 'true' : `${alias}.queue <> 'security'`;
}

module.exports = { staffTicketFilter, can, hasRole, rolesOf, rolesFor, refresh, setOverrides, GRANTS, MODULES, PERM_LABELS, ADMIN_ONLY, LOCKED, SENSITIVE, ROLE_LABELS, ROLE_DESCRIPTIONS, STAFF_ROLES, CUSTOMER_ROLES, ticketVisibility };
