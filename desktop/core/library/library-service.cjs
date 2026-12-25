'use strict';

const { createHash } = require('node:crypto');
const { librarySchemas } = require('../../contracts/library-contract.cjs');
const { managementSchemas } = require('../../contracts/library-management-contract.cjs');
const { manageLibrary } = require('./library-management.cjs');
const { signalCheck, visionError } = require('../../contracts/errors.cjs');
const { readLibraryFile, writeLibraryFile } = require('./library-file.cjs');
const { selectLibrary, validateLibrary, mergeLibrary, countStaleBindings } = require('./library-merge.cjs');

function bindings(data) {
  return data.testCases ? { staleBindings: countStaleBindings(data) } : {};
}

// Bind confirmation to the selected bytes, scope and destination. Editing any
// library while the preview is open must trigger a new preview.
function previewDigest(source, scope, current) {
  const hash = createHash('sha256').update(source).update(scope);
  for (const key of Object.keys(current)) {
    hash.update(key);
    for (const item of current[key]) hash.update(JSON.stringify(item));
  }
  return hash.digest('hex');
}

function createLibraryService({ views, sequences, testCases, file, sequenceFile, testCaseFile }) {
  const snapshot = (current, includeCases) => ({
    groups: current.groups, views: current.views, links: current.links, sequences: sequences.readLibrary(),
    ...(includeCases && { testCases: testCases.readLibrary() }),
  });

  function commit(operation, rows) {
    const write = caseFile => sequences[operation](rows, file, caseFile);
    if (rows.testCases?.length) testCases[operation](rows.testCases, write);
    else write();
  }
  const services = { views, sequences, testCases, snapshot, commit, previewDigest };

  async function exportLibrary(args, signal) {
    const data = await views.transferLibrary(signal, current => ({
      result: validateLibrary(selectLibrary(snapshot(current, args.scope === 'project'), args.scope)),
    }));
    signalCheck(signal);
    const digest = await writeLibraryFile(args, data, [file, sequenceFile, testCaseFile], signal);
    const counts = Object.fromEntries(Object.keys(data).map(key => [key, data[key].length]));
    const empty = Object.fromEntries(Object.keys(data).map(key => [key, 0]));
    return { scope: args.scope, counts, skipped: empty, renamed: { ...empty }, digest, ...bindings(data) };
  }

  async function importLibrary(args, signal) {
    const { filePath, scope, dryRun } = args;
    const source = await readLibraryFile(filePath, signal);
    const incoming = selectLibrary(validateLibrary(source.data), scope);
    return views.transferLibrary(signal, current => {
      // Even a sequences-only import must not reactivate a case whose old
      // sequence ID was deleted locally and then reused in another project.
      const local = snapshot(current, true);
      const digest = previewDigest(source.digest, scope, local);
      if (!dryRun && args.digest !== digest) {
        throw visionError('LIBRARY_CHANGED', '导入文件或本机数据已变化，请重新预览');
      }
      const { data, counts, renamed, skipped } = mergeLibrary(local, incoming);
      const result = { scope, counts, renamed, skipped, digest, dryRun, ...bindings(incoming) };
      if (dryRun || !Object.values(counts).some(Boolean)) return { result };
      const added = Object.fromEntries(Object.keys(data).map(key => [key, data[key].slice(local[key].length)]));
      signalCheck(signal);
      commit('appendLibrary', added);
      const next = counts.views || counts.links || counts.groups
        ? { groups: data.groups, views: data.views, links: data.links } : undefined;
      return { result, next };
    });
  }

  return async function library(method, input, { signal } = {}) {
    signalCheck(signal);
    if (typeof method !== 'string') throw visionError('INVALID_ARGUMENT', '库管理参数无效');
    const management = Object.hasOwn(managementSchemas, method);
    const schemas = management ? managementSchemas : librarySchemas;
    const parsed = Object.hasOwn(schemas, method) && schemas[method].safeParse(input);
    if (!parsed.success) {
      if (!management) throw visionError('INVALID_ARGUMENT', '数据库导入导出参数无效');
      const where = parsed.error.issues[0].path.join('.');
      throw visionError('INVALID_ARGUMENT', '库管理参数无效' + (where && ' · ' + where));
    }
    try {
      if (management) return await manageLibrary(services, method, parsed.data, signal);
      return await (method === 'exportLibrary' ? exportLibrary : importLibrary)(parsed.data, signal);
    } catch (error) {
      signalCheck(signal);
      if (error.code === 'EEXIST') throw visionError('LIBRARY_FILE_EXISTS', '目标数据库文件已经存在');
      // SQLite reports writes to all attached databases via the sequence
      // connection. Avoid identifying the wrong library on a failed merge.
      if ((management || (method === 'importLibrary' && parsed.data.scope === 'project')) &&
          error.code === 'SEQUENCE_STORE_FAILED') {
        throw visionError('LIBRARY_IO_FAILED', '无法读写数据库文件，请检查目录权限和存储空间');
      }
      if (/^(LIBRARY_|STORE_|SEQUENCE_|TEST_CASE_|BUSY|CANCELLED|LIMIT_REACHED|LINK_|GROUP_|VIEW_|INVALID_ARGUMENT)/.test(error.code)) throw error;
      throw visionError('LIBRARY_IO_FAILED', '无法读写数据库文件，请检查目录权限和存储空间');
    }
  };
}

module.exports = { createLibraryService };
