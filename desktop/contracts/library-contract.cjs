'use strict';

const path = require('node:path');
const { z } = require('zod');

// File paths are local API inputs. The renderer and MCP may only request a scope.
// "all" predates the test case library. Keep its original transfer scope.
const libraryScope = z.enum(['all', 'sequences', 'project']);
const scope = libraryScope.default('all');
const filePath = z.string().refine(value =>
  path.isAbsolute(value) && !value.includes('\0') && path.extname(value).toLowerCase() === '.sqlite');
const librarySchemas = {
  exportLibrary: z.strictObject({ filePath, scope, overwrite: z.boolean().default(false) }),
  importLibrary: z.strictObject({
    filePath, scope, dryRun: z.boolean().default(true),
    digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }).refine(args => args.dryRun || args.digest),
};

module.exports = { librarySchemas, libraryScope };
