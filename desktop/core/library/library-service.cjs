'use strict';

const { createHash } = require('node:crypto');
const { librarySchemas } = require('../../contracts/library-contract.cjs');
const { signalCheck, visionError } = require('../../contracts/errors.cjs');
const { readLibraryFile, writeLibraryFile } = require('./library-file.cjs');
const { selectLibrary, validateLibrary, mergeLibrary } = require('./library-merge.cjs');

const keys = ['groups', 'views', 'links', 'sequences'];
const counts = data => Object.fromEntries(keys.map(key => [key, data?.[key].length ?? 0]));

// Bind confirmation to the selected bytes, scope and destination. Editing either
// library while the preview is open must trigger a new preview.
function previewDigest(source, scope, current) {
  const hash = createHash('sha256').update(source).update(scope);
  for (const key of keys) {
    hash.update(key);
    for (const item of current[key]) hash.update(JSON.stringify(item));
  }
  return hash.digest('hex');
}

function createLibraryService({ views, sequences, file, sequenceFile, testCaseFile }) {
  const snapshot = current => ({ groups: current.groups, views: current.views, links: current.links,
    sequences: sequences.readLibrary() });

  async function exportLibrary(args, signal) {
    const data = await views.transferLibrary(signal, current => ({
      result: validateLibrary(selectLibrary(snapshot(current), args.scope)),
    }));
    signalCheck(signal);
    const digest = await writeLibraryFile(args, data, [file, sequenceFile, testCaseFile], signal);
    return { scope: args.scope, counts: counts(data), skipped: counts(), renamed: counts(), digest };
  }

  async function importLibrary(args, signal) {
    const { filePath, scope, dryRun } = args;
    const source = await readLibraryFile(filePath, signal);
    const incoming = selectLibrary(validateLibrary(source.data), scope);
    return views.transferLibrary(signal, current => {
      const local = snapshot(current);
      const digest = previewDigest(source.digest, scope, local);
      if (!dryRun && args.digest !== digest) {
        throw visionError('LIBRARY_CHANGED', '导入文件或本机数据已变化，请重新预览');
      }
      const { data, counts, renamed, skipped } = mergeLibrary(local, incoming);
      const result = { scope, counts, renamed, skipped, digest, dryRun };
      if (dryRun || !Object.values(counts).some(Boolean)) return { result };
      const added = Object.fromEntries(keys.map(key => [key, data[key].slice(local[key].length)]));
      signalCheck(signal);
      sequences.appendLibrary(added, file);
      const next = counts.views || counts.links || counts.groups
        ? { groups: data.groups, views: data.views, links: data.links } : undefined;
      return { result, next };
    });
  }

  return async function library(method, input, { signal } = {}) {
    signalCheck(signal);
    const parsed = Object.hasOwn(librarySchemas, method) && librarySchemas[method].safeParse(input);
    if (!parsed.success) throw visionError('INVALID_ARGUMENT', '数据库导入导出参数无效');
    try {
      return await (method === 'exportLibrary' ? exportLibrary : importLibrary)(parsed.data, signal);
    } catch (error) {
      signalCheck(signal);
      if (error.code === 'EEXIST') throw visionError('LIBRARY_FILE_EXISTS', '目标数据库文件已经存在');
      if (/^(LIBRARY_|STORE_|SEQUENCE_|BUSY|CANCELLED|LIMIT_REACHED|LINK_CONFLICT|INVALID_ARGUMENT)/.test(error.code)) throw error;
      throw visionError('LIBRARY_IO_FAILED', '无法读写数据库文件，请检查目录权限和存储空间');
    }
  };
}

module.exports = { createLibraryService };
