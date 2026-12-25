'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { visionError, signalCheck } = require('../contracts/errors.cjs');
const { libraryScope } = require('../contracts/library-contract.cjs');

const formats = {
  all: {
    save: '导出视图和步骤', open: '导入视图和步骤', defaultPath: 'VibeTesting-library.sqlite',
    message: '包含视图库和已保存的步骤序列。',
  },
  sequences: {
    save: '导出步骤及关联视图', open: '导入步骤及关联视图', defaultPath: 'VibeTesting-sequences.sqlite',
    message: '包含已保存的步骤序列和关联视图。未指定目标视图的识别步骤会带上全部候选视图。',
  },
  project: {
    save: '总导出', open: '总导入', defaultPath: 'VibeTesting-project.sqlite',
    message: '包含测试用例、视图库、已保存的步骤序列和用例绑定。执行记录不随文件迁移。',
  },
};

function inside(directory, file) {
  const relative = path.relative(directory, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function checkDestination(userData, file) {
  // Resolve the parent separately because a new destination does not exist yet.
  const [profile, parent, target] = await Promise.all([
    fs.realpath(userData), fs.realpath(path.dirname(file)),
    fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; }),
  ]);
  if (inside(userData, file) || inside(profile, parent) || (target && (!target.isFile() || target.nlink > 1))) {
    throw visionError('INVALID_ARGUMENT', '请在应用数据目录之外选择独立的 SQLite 文件');
  }
}

function summary({ scope, counts, skipped, renamed, digest, dryRun, staleBindings }) {
  return { scope, counts, skipped, renamed, digest, dryRun, ...(scope === 'project' && { staleBindings }) };
}

// Only the native dialogs select paths. Neither the renderer nor a remote caller
// can supply one, or commit an import independently of its preview.
async function showLibraryDialog({ dialog, window, t, userData, library }, method, scope, signal) {
  const exporting = method === 'exportLibrary';
  if ((!exporting && method !== 'importLibrary') || !libraryScope.safeParse(scope).success) {
    throw visionError('INVALID_ARGUMENT', '无效的数据库操作或范围');
  }
  signalCheck(signal);
  const format = formats[scope];
  const options = {
    filters: [{ name: t('氛围测试 SQLite 数据库'), extensions: ['sqlite'] }],
    message: t(format.message),
  };
  const result = exporting
    ? await dialog.showSaveDialog(window, {
      ...options, title: t(format.save), defaultPath: format.defaultPath,
      // macOS and Windows confirm replacement natively. Linux opts in.
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    })
    : await dialog.showOpenDialog(window, {
      ...options, title: t(format.open),
      buttonLabel: t('预览合并'), properties: ['openFile'],
    });
  signalCheck(signal);
  if (result.canceled) return null;
  const filePath = exporting ? result.filePath : result.filePaths[0];
  if (!filePath || path.extname(filePath).toLowerCase() !== '.sqlite') {
    throw visionError('INVALID_ARGUMENT', '请选择扩展名为 .sqlite 的数据库文件');
  }
  const args = { scope, filePath };
  if (exporting) {
    await checkDestination(userData, filePath);
    signalCheck(signal);
    return summary(await library(method, { ...args, overwrite: true }, { signal }));
  }
  const preview = await library(method, { ...args, dryRun: true }, { signal });
  signalCheck(signal);
  if (!Object.values(preview.counts).some(Boolean)) return summary(preview);
  const counts = values => t(scope === 'project'
    ? '用例 {testCases} · 分组 {groups} · 视图 {views} · 跳转 {links} · 序列 {sequences}'
    : '分组 {groups} · 视图 {views} · 跳转 {links} · 序列 {sequences}', values);
  const { response } = await dialog.showMessageBox(window, {
    type: 'question', signal,
    message: t('合并「{filename}」中的数据？', { filename: path.basename(filePath) }),
    detail: [
      options.message,
      '',
      t('新增　{counts}', { counts: counts(preview.counts) }),
      t('跳过重复项　{counts}', { counts: counts(preview.skipped) }),
      t('新增项中已改名　{counts}', { counts: counts(preview.renamed) }),
      '',
      ...(preview.staleBindings ? [t('有 {count} 处步骤绑定已失效，导入后仍需重新绑定。', { count: preview.staleBindings })] : []),
      t('原有数据将保留，导入的步骤不会自动执行。请在运行前核对操作和目标。'),
    ].join('\n'),
    buttons: [t('合并导入'), t('取消')], defaultId: 1, cancelId: 1,
  });
  signalCheck(signal);
  if (response !== 0) return null;
  return summary(await library(method, { ...args, digest: preview.digest, dryRun: false }, { signal }));
}

module.exports = { showLibraryDialog };
