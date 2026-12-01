'use strict';
// The Administration page: everything that is set-up or oversight rather than daily work. Each tile appears only for people who may use it.
const perms = require('./perms');

function tiles(user) {
  if (!user || user.kind !== 'staff') return [];
  const can = (p) => perms.can(user, p);
  return [
    can('settings.manage') && { label: 'Settings', href: '/admin/settings', icon: 'settings', text: 'Business hours, SLA clocks, security, themes, currencies, contract and tender settings, reminders.' },
    can('user.manage') && { label: 'User management', href: '/admin/users', icon: 'user', text: 'Staff and customer accounts, roles, availability, password resets, and Active Directory (connect, import people, sign-in).' },
    (can('user.manage') || can('audit.view')) && { label: 'Roles and access', href: '/admin/roles', icon: 'shield', text: can('user.manage') ? 'What each role may do: change it, compare roles, see who has a permission.' : 'What each role may do, and who has each permission (view).' },
    (can('user.manage') || can('audit.view')) && { label: 'Access review', href: '/admin/access-review', icon: 'check', text: 'Every account with its roles, last sign-in and two-step verification; what needs a look; record the review.' },
    can('audit.view') && { label: 'Audit log', href: '/audit', icon: 'log', text: 'Who did what, when, and from where.' },
    can('mail.view') && { label: 'E-mail', href: '/mail', icon: 'mail', text: 'Shared mailboxes that turn e-mail into tickets, their health, and the outgoing mail log.' },
    can('customer.view') && { label: 'Service catalogue', href: '/catalogue', icon: 'grid', text: can('catalogue.manage') ? 'The services you offer: add, edit, retire.' : 'The services we offer (view).' },
    can('automation.manage') && { label: 'Automation rules', href: '/admin/automation', icon: 'refresh', text: 'Rules applied to every new ticket: priority, queue, tier, who it is assigned to, a note.' },
    can('ticket.view') && { label: 'SLA policies', href: '/sla', icon: 'clock', text: can('sla.configure') ? 'Response and resolution targets, calendars and holidays.' : 'Response and resolution targets, calendars and holidays (view).' },
  ].filter(Boolean);
}

module.exports = { tiles };
