/* commands-outputs.js — Project custom fields and research outputs: create, edit, delete.
 *
 * The rules here used to live in kvSave / kvEditSave / kvDel and outputSave / outputEditSave /
 * outputDel in app.js, mixed with reading the dialog and showing toasts. Message wording is kept
 * exactly as the dialogs had it. Uploading or attaching a file is not part of this domain: an
 * output only LINKS to a file that already exists on the same project.
 */
(function (global) {
  'use strict';

  const Commands = global.Commands;
  const DB = global.DB;
  const UI = global.UI;

  const has = (input, key) => input[key] !== undefined;

  /* ---------------- Custom fields (kv) ---------------- */

  // moved from app.js kvSave / kvEditSave: both name and value are required, and both are trimmed.
  function checkKeyValue(key, value, h) {
    if (!key || !value) h.fail('required', 'Both field name and value are required', !key ? 'key' : 'value');
  }

  Commands.define({
    name: 'customFields.create',
    title: 'Add Custom Field',
    description: 'Add a custom name/value field to a project (for example "Ethics Approval No." = "ET-2026-014"). Both the name and the value are required. If the project already has a field with the same name it asks for confirmation first, and if the project is archived it asks for confirmation before adding to it. Returns the new field\'s id.',
    input: {
      type: 'object',
      properties: {
        projectId: { type: 'integer', description: 'The project this field belongs to.' },
        key: { type: 'string', description: 'Field name, for example "Ethics Approval No.". Required. Line breaks are removed.' },
        value: { type: 'string', description: 'Field value. Required. Line breaks are removed.' }
      },
      required: ['projectId', 'key', 'value']
    },
    run(input, h) {
      h.need('projects', input.projectId, 'Project', 'projectId');
      const key = h.line(input.key, 'key'); const value = h.line(input.value, 'value');
      checkKeyValue(key, value, h);
      h.project(input.projectId, { field: 'projectId' });
      h.distinctName('kv', 'key', key, { label: 'custom field', where: 'project_id=?', params: [input.projectId] });
      DB.run('INSERT INTO kv (project_id, key, value) VALUES (?,?,?)', [input.projectId, key, value]);
      return { id: h.lastId(), entity: 'kv', message: 'Field added' };
    }
  });

  Commands.define({
    name: 'customFields.update',
    title: 'Edit Custom Field',
    description: 'Change the name and/or value of a project\'s custom field. Send the id and only what changes. Both name and value must still be filled in afterwards. Renaming it to a name another field on the same project already has asks for confirmation first. A field cannot be moved to another project.',
    input: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'The custom field\'s id.' },
        key: { type: 'string', description: 'New field name.' },
        value: { type: 'string', description: 'New field value.' }
      },
      required: ['id']
    },
    run(input, h) {
      const before = h.need('kv', input.id, 'Custom field');
      const key = has(input, 'key') ? h.line(input.key, 'key') : h.line(before.key, 'key');
      const value = has(input, 'value') ? h.line(input.value, 'value') : h.line(before.value, 'value');
      checkKeyValue(key, value, h);
      // Only a rename can create a second field with the same name.
      if (Commands.fold(key) !== Commands.fold(before.key)) {
        h.distinctName('kv', 'key', key, { label: 'custom field', exceptId: input.id, where: 'project_id=?', params: [before.project_id] });
      }
      DB.run('UPDATE kv SET key=?, value=? WHERE id=?', [key, value, input.id]);
      return { id: input.id, entity: 'kv', message: 'Field updated' };
    }
  });

  Commands.define({
    name: 'customFields.delete',
    title: 'Delete Custom Field',
    description: 'Permanently delete a custom field from a project. Needs a person\'s confirmation, and cannot be undone. The result says data.outcome "deleted".',
    destructive: true,
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The custom field\'s id.' } }, required: ['id'] },
    run(input, h) {
      const item = h.need('kv', input.id, 'Custom field');
      h.confirm('delete', {
        title: 'Delete Field',
        message: `Delete custom field "${item.key}"? This cannot be undone.`,
        confirmText: 'Delete', danger: true
      });
      DB.run('DELETE FROM kv WHERE id=?', [input.id]);
      return { id: input.id, entity: 'kv', message: 'Field deleted', data: { outcome: 'deleted' } };
    }
  });

  /* ---------------- Research outputs ---------------- */

  // Every editable field of an output: what a caller sends. create and update both read this, so
  // a field added later cannot be accepted by one and forgotten by the other.
  const OUTPUT_FIELDS = {
    type: { type: 'string', description: 'Output type from the facility\'s Output Type list (publication, acknowledgement, dataset, thesis, software, talk, poster, other, or a type the facility added). Required when adding an output; an edit cannot change it to blank.' },
    title: { type: 'string', description: 'Title of the output. Required when adding an output; an edit cannot make it blank. Line breaks are removed.' },
    reference: { type: 'string', description: 'Journal citation, repository / accession, venue, institution — what it means depends on the type. Blank for types that do not use it.' },
    doi: { type: 'string', description: 'DOI, as 10.xxxx/yyyy, "doi:10.xxxx/yyyy" or a doi.org link (stored as 10.xxxx/yyyy). Accepted forms: the bare DOI, the DOI after "doi:", or after https://doi.org/, https://dx.doi.org/ or http://doi.org/. Output types that do not carry a DOI ignore this field.' },
    url: { type: 'string', description: 'A full web address starting with http:// or https://.' },
    authors: { type: 'string', description: 'One author per line, or separated with semicolons.' },
    acknowledgesFacility: { type: 'boolean', description: 'True if the output acknowledges the facility.' },
    date: { type: ['string', 'null'], format: 'date', description: 'Date of the output, YYYY-MM-DD. Blank or null means "the day it was logged".' },
    note: { type: 'string', description: 'Free-text note.' },
    fileId: { type: ['integer', 'null'], description: 'Id of a file already attached to THIS project to link to the output; null unlinks the file. The file itself is never created or deleted here.' }
  };

  // Which optional fields a type uses. The table is the one the dialog hides fields by
  // (window.OUTPUT_TYPE_FIELDS in js/consts.js); a type the table does not know — one the facility
  // added — falls back to `default`, which shows everything. Read at call time, never copied.
  function usedFields(type) {
    const table = global.OUTPUT_TYPE_FIELDS || {};
    const def = (Object.prototype.hasOwnProperty.call(table, type) && table[type]) || table.default || { fields: [] };
    return def.fields;
  }

  function fromRow(o) {
    return {
      type: o.type || '', title: o.title || '', reference: o.reference || '', doi: o.doi || '', url: o.url || '',
      authors: o.authors || '', acknowledgesFacility: !!o.acknowledges_facility, date: o.date || '', note: o.note || ''
    };
  }

  // The checks create and update both make, in the dialog's order. Returns the values ready to
  // store. A field the chosen type does not use is stored blank and is NOT validated (ruling O1).
  function validate(v, h, current, edit) {
    const type = h.line(v.type, 'type'); const title = h.line(v.title, 'title');
    // Judged on what CHANGED (the Edit dialog sends every field every time): an older output that
    // has no type, no title, a DOI that is not in the 10.xxxx/yyyy form or a web address that does
    // not start with http stays editable until that value is changed. Changing it TO blank, or
    // adding an output with one, is refused as before.
    const typeMissing = !type && !(current && !h.line(current.type, 'type'));
    const titleMissing = !title && !(current && !h.line(current.title, 'title'));
    if (typeMissing || titleMissing) h.fail('required', 'Type and title are required', typeMissing ? 'type' : 'title');
    h.vocab('OUTPUT_TYPE', type, { field: 'type', label: 'Type', current: current ? current.type : null });
    const uses = usedFields(type);

    // A field the type does not use is never validated. On create it is stored blank. On update it
    // is stored blank when the caller sent a value or the type changed; otherwise the stored value
    // is left exactly as it is (`edit` = { before, sent }).
    const keep = (name, col, sentKey) => {
      if (!edit || edit.sent[sentKey] !== undefined || edit.before.type !== type) return null;
      return { value: edit.before[col] };
    };
    const kr = uses.includes('reference') ? null : keep('reference', 'reference', 'reference');
    const kd = uses.includes('doi') ? null : keep('doi', 'doi', 'doi');
    const ku = uses.includes('url') ? null : keep('url', 'url', 'url');
    const ka = uses.includes('authors') ? null : keep('authors', 'authors', 'authors');
    const kk = uses.includes('acknowledges_facility') ? null : keep('ack', 'acknowledges_facility', 'acknowledgesFacility');
    const reference = uses.includes('reference') ? h.line(v.reference, 'reference') : (kr ? kr.value : '');
    const doiRaw = uses.includes('doi') ? h.line(v.doi, 'doi') : '';
    const doiKept = !!(current && doiRaw && doiRaw === h.line(current.doi, 'doi'));
    const doi = uses.includes('doi') ? (doiRaw ? (doiKept ? current.doi : UI.normalizeDoi(doiRaw)) : '') : (kd ? kd.value : '');
    if (doiRaw && !doi) h.fail('invalid-doi', 'Enter a valid DOI, e.g. 10.1000/xyz123', 'doi');
    const url = uses.includes('url') ? h.line(v.url, 'url') : (ku ? ku.value : '');
    const urlKept = !!(current && url && url === h.line(current.url, 'url'));
    if (uses.includes('url') && url && !urlKept && !UI.isSafeUrl(url)) h.fail('invalid-url', 'Enter a full web address starting with http:// or https://', 'url');
    const authors = uses.includes('authors') ? h.clean(v.authors, 'authors') : (ka ? ka.value : '');
    const ack = uses.includes('acknowledges_facility') ? (v.acknowledgesFacility ? 1 : 0) : (kk ? kk.value : 0);
    return { type, title, reference, doi, url, authors, ack, date: v.date == null ? '' : String(v.date), note: h.clean(v.note, 'note') };
  }

  // A linked file must be a file of the same project (ruling O1).
  function checkFile(fileId, projectId, h) {
    if (fileId == null) return null;
    const f = h.need('files', fileId, 'File', 'fileId');
    if (f.project_id !== projectId) h.fail('wrong-project', `File "${f.name}" belongs to a different project and cannot be linked to this output`, 'fileId');
    return fileId;
  }

  Commands.define({
    name: 'outputs.create',
    title: 'Add Research Output',
    description: 'Log a research output (publication, dataset, thesis, software, talk, poster, acknowledgement, …) against a project. Type and title are required. Fields the chosen type does not use (a thesis, talk or poster has no DOI) are stored blank rather than checked. A DOI must look like 10.xxxx/yyyy and a URL must start with http:// or https://. A linked file must already be attached to the same project. If the project is archived it asks for confirmation first. Returns the new output\'s id.',
    input: { type: 'object', properties: Object.assign({ projectId: { type: 'integer', description: 'The project the output belongs to.' } }, OUTPUT_FIELDS), required: ['projectId'] },
    run(input, h) {
      h.need('projects', input.projectId, 'Project', 'projectId');
      const v = validate(input, h, null);
      const fileId = checkFile(input.fileId == null ? null : input.fileId, input.projectId, h);
      h.project(input.projectId, { field: 'projectId' });
      DB.run('INSERT INTO project_outputs (project_id, type, title, reference, date, note, doi, url, authors, acknowledges_facility, file_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [input.projectId, v.type, v.title, v.reference, v.date, v.note, v.doi, v.url, v.authors, v.ack, fileId]);
      return { id: h.lastId(), entity: 'project_outputs', message: 'Output added' };
    }
  });

  Commands.define({
    name: 'outputs.update',
    title: 'Edit Research Output',
    description: 'Change a research output. Send the id and only the fields that change; everything else is left as it is. A field the output\'s type does not use is never checked: it is stored blank if you send a value for it, and cleared when you change the type to one that does not use it; if the type stays the same and you do not send it, the stored value is left exactly as it is. The output stays on its project. fileId relinks the output to another file of the same project (a file of another project is refused), or null unlinks it; unlinking deletes nothing, the file stays attached to the project.',
    input: { type: 'object', properties: Object.assign({ id: { type: 'integer', description: 'The output\'s id.' } }, OUTPUT_FIELDS), required: ['id'] },
    run(input, h) {
      const before = h.need('project_outputs', input.id, 'Output');
      const patch = Object.assign({}, input);
      delete patch.id; delete patch.fileId;
      const v = validate(Object.assign(fromRow(before), patch), h, before, { before, sent: patch });
      // The file only has to be checked when it is being changed; an output that already carries a
      // file keeps it through an edit of anything else.
      let fileId = before.file_id == null ? null : before.file_id;
      if (has(input, 'fileId')) {
        fileId = input.fileId;
        if (fileId !== before.file_id) checkFile(fileId, before.project_id, h);
      }
      DB.run('UPDATE project_outputs SET type=?, title=?, reference=?, date=?, note=?, doi=?, url=?, authors=?, acknowledges_facility=?, file_id=? WHERE id=?',
        [v.type, v.title, v.reference, v.date, v.note, v.doi, v.url, v.authors, v.ack, fileId, input.id]);
      return { id: input.id, entity: 'project_outputs', message: 'Output updated' };
    }
  });

  Commands.define({
    name: 'outputs.delete',
    title: 'Delete Research Output',
    description: 'Permanently delete a research output record. Needs a person\'s confirmation, and cannot be undone. A file linked to the output stays attached to the project. The result says data.outcome "deleted".',
    destructive: true,
    input: { type: 'object', properties: { id: { type: 'integer', description: 'The output\'s id.' } }, required: ['id'] },
    run(input, h) {
      const item = h.need('project_outputs', input.id, 'Output');
      h.confirm('delete', {
        title: 'Delete Output',
        message: `Delete research output "${item.title}"? This cannot be undone.`,
        confirmText: 'Delete', danger: true
      });
      DB.run('DELETE FROM project_outputs WHERE id=?', [input.id]);
      return { id: input.id, entity: 'project_outputs', message: 'Output deleted', data: { outcome: 'deleted' } };
    }
  });
})(window);
