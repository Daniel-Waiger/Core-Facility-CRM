/* commands-categories.js — A booking category's billing policy: `categories.get` (read), `categories.update` (Admin Mode) and
 * `categories.updateAll` (Admin Mode, internal: the Settings card's all-or-nothing save of several rows).
 *
 * Part of the command layer; see js/commands.js for the contract every command follows.
 *
 * A booking category (sync, consult, assisted session, training, or one the facility added) carries a billing policy, one row of
 * category_policies: what percent of a staff member's rate it bills (`staff_pct`), whether it needs a facility staff member
 * (`requires_staff`), whether training follows the assisted session's staff percent (`follow_assisted`), and, since issue #71, the
 * category's default discount (`default_discount_pct`): the percent taken off the STAFF lines of a booking in that category (a consult is
 * free but shows what the facility's time is worth). The owner's ruling on Q1 (rulings.md section 7): instruments are always charged,
 * unless Admin Mode approves the discount on one booking's instruments too (bookings.* `categoryDiscountInstruments`). Until #71 the
 * Settings card wrote the table directly; now the card and the assistant both go through `categories.update`, so its rules are written
 * once. A booking keeps the discount it was saved with (js/commands-bookings.js, derivePercents): changing a policy here changes
 * new bookings and bookings re-priced after a change of category, never a saved total.
 */
(function (global) {
  'use strict';

  const Commands = global.Commands;
  const DB = global.DB;

  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined;
  // Only training can follow the assisted session's staff percent: it is the one row the Settings card offers it on.
  const FOLLOWS = 'training';

  // One category's policy as the commands give it: numbers and true / false, the category's name being the facility's own text.
  function policyOf(category) {
    const raw = DB.getCategoryPolicyRaw(category);
    const billed = DB.categoryPolicy(category);
    return {
      category,
      staffPct: raw.staff_pct,
      requiresStaff: raw.requires_staff,
      followAssisted: raw.follow_assisted,
      // The staff percent bookings in this category are actually billed at (training that follows the assisted session reads its percent).
      billedStaffPct: Math.min(100, Math.max(0, Number(billed.staff_pct) || 0)),
      defaultDiscountPct: raw.default_discount_pct
    };
  }

  Commands.define({
    name: 'categories.get',
    title: 'Get Category Billing',
    description: 'The billing policy of every booking category (the categories of lists.get "booking-category"), or of one when `category` is sent: `staffPct`, the percent of a facility staff member\'s hourly rate the category bills (`billedStaffPct` is the percent actually billed: training can follow the assisted session\'s percent, `followAssisted`); `requiresStaff`, whether a booking in it needs a facility staff member; and `defaultDiscountPct`, the category\'s default discount, which a new booking in that category gets on its staff time (overhead and tax follow it, so 100 makes a staff-only booking free while still showing what it is worth). Instruments are charged in full: the discount covers a booking\'s instruments only when an admin approves that for the one booking (bookings.update `categoryDiscountInstruments`). A booking keeps the discount it was saved with; an admin can revoke it on one booking (bookings.update `categoryDiscount`). Change a policy with categories.update.',
    readOnly: true,
    input: {
      type: 'object',
      properties: {
        category: { type: 'string', maxLength: 200, description: 'One category, exactly as lists.get "booking-category" gives it. Leave out for every category.' }
      }
    },
    run(input, h) {
      const all = DB.vocabList('BOOKING_CATEGORY').filter((t) => t !== 'Other');
      // In the list's own order, which for an assistant whose contacts are hidden is the order of what it is shown (h.vocabOrder).
      let names = h.vocabOrder('BOOKING_CATEGORY', all);
      if (input.category != null && input.category !== '') {
        // Compared with the name as the caller is shown it (h.shown), never the stored text, so a hidden value cannot be guessed by name.
        const wanted = names.filter((c) => h.shown(c) === input.category);
        if (!wanted.length) h.fail('not-found', `"${input.category}" is not a booking category`, 'category');
        names = wanted;
      }
      const categories = names.map(policyOf);
      return { message: `${categories.length} categor${categories.length === 1 ? 'y' : 'ies'}`, data: { categories } };
    }
  });

  // The properties of one category's change: categories.update takes them at its top level, categories.updateAll once per row.
  const POLICY_PROPERTIES = {
    category: { type: 'string', description: 'The category, exactly as lists.get "booking-category" gives it.' },
    staffPct: { type: 'number', description: 'Percent of a facility staff member\'s hourly rate this category bills, 0-100.' },
    requiresStaff: { type: 'boolean', description: 'True when a booking in this category needs a facility staff member.' },
    followAssisted: { type: 'boolean', description: 'Training only: true to bill staff time at the assisted session\'s percent instead of its own.' },
    defaultDiscountPct: { type: 'number', description: 'The category\'s default discount percent, 0-100, taken off the staff time of a new booking in it (instruments are charged in full unless an admin approves the discount for one booking\'s instruments).' }
  };

  // Every rule of one category's change, written once: checks the change and returns what would be stored, writing nothing. `prefix`
  // puts a field's name inside the row it came from ("categories[2].staffPct") when categories.updateAll checks a set of rows.
  function planPolicy(input, h, prefix) {
    const p = prefix || '';
    // A category on the booking-category list, exactly (the Settings card has one row per term of that list).
    const category = h.vocab('BOOKING_CATEGORY', input.category, { field: p + 'category', label: 'Category' });
    if (!category) h.fail('required', 'A category is required', p + 'category');
    const stored = DB.getCategoryPolicyRaw(category);
    const next = {
      staff_pct: has(input, 'staffPct') ? input.staffPct : stored.staff_pct,
      requires_staff: has(input, 'requiresStaff') ? input.requiresStaff : stored.requires_staff,
      follow_assisted: has(input, 'followAssisted') ? input.followAssisted : stored.follow_assisted,
      default_discount_pct: has(input, 'defaultDiscountPct') ? input.defaultDiscountPct : stored.default_discount_pct
    };
    // Sent versus changed: a percent is checked when it CHANGES, so a policy stored by an older version outside 0-100 stays editable
    // in its other fields. The wording is the Settings card's own.
    const range = (key, field, label) => {
      if (next[key] === stored[key]) return;
      if (next[key] < 0 || next[key] > 100) h.fail(next[key] < 0 ? 'too-small' : 'too-large', `"${category}" ${label} must be between 0 and 100`, p + field);
    };
    range('staff_pct', 'staffPct', 'staff %');
    range('default_discount_pct', 'defaultDiscountPct', 'default discount %');
    if (next.follow_assisted && !stored.follow_assisted && category !== FOLLOWS) {
      h.fail('invalid-value', 'Only training can follow the assisted session\'s staff percent', p + 'followAssisted');
    }
    return { category, next };
  }

  Commands.define({
    name: 'categories.update',
    title: 'Edit Category Billing',
    description: 'Change one booking category\'s billing policy. Send the category and only what changes: `staffPct` (0-100, the percent of a facility staff member\'s hourly rate the category bills), `requiresStaff` (a booking in it needs a facility staff member), `followAssisted` (training only: bill at the assisted session\'s staff percent) and `defaultDiscountPct` (0-100, the discount a new booking in the category gets on its staff time; 100 makes a staff-only booking free while it still shows what it is worth). Instruments are charged in full: the discount covers a booking\'s instruments only when an admin approves that for the one booking. Applies to new bookings and to a booking that is re-priced after its category changes; a saved booking keeps the discount and the total it was saved with. See categories.get for the current policy. Needs Admin Mode.',
    input: { type: 'object', properties: POLICY_PROPERTIES, required: ['category'] },
    run(input, h) {
      h.admin('Only Admin Mode can change category billing');
      const { category, next } = planPolicy(input, h);
      DB.setCategoryPolicy(category, next);
      const row = DB.row('SELECT rowid AS id FROM category_policies WHERE category=?', [category]);
      return {
        ...(row ? { id: row.id } : {}),
        entity: 'category_policies',
        message: `Category billing for "${category}" saved`,
        data: { policy: policyOf(category) }
      };
    }
  });

  /* The Settings Category Billing card's Save: every changed row in ONE command, so the card's save is all or nothing (one transaction,
     like every command). Every row is checked first, by the same rules as categories.update (planPolicy), so a refusal of any row
     writes nothing; then each row is saved as a step (h.call 'categories.update'), each logged on its own line under its category, the
     set on one more line. `internal`: only the app's own card uses it; the assistant changes one category at a time with
     categories.update, through the approval dialog, so the assistant's tool list and the dialog's readers are unchanged. */
  Commands.define({
    name: 'categories.updateAll',
    title: 'Save Category Billing',
    description: 'Change the billing policy of several booking categories at once, all or nothing: each entry is what categories.update takes. Needs Admin Mode.',
    internal: true,
    input: {
      type: 'object',
      properties: {
        categories: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object', properties: POLICY_PROPERTIES, required: ['category'] } }
      },
      required: ['categories']
    },
    run(input, h) {
      h.admin('Only Admin Mode can change category billing');
      const seen = new Set();
      const plans = input.categories.map((row, i) => {
        const plan = planPolicy(row, h, `categories[${i}].`);
        if (seen.has(plan.category)) h.fail('invalid-value', `"${plan.category}" is listed twice`, `categories[${i}].category`);
        seen.add(plan.category);
        return plan;
      });
      const ids = input.categories.map((row) => h.call('categories.update', row).id);
      return {
        entity: 'category_policies',
        message: 'Category billing policies saved',
        data: { ids, policies: plans.map((p) => policyOf(p.category)) }
      };
    }
  });
})(window);
