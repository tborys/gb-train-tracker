/**
 * Lets `node --test` import the web app's .tsx components: Node strips types
 * from .ts but cannot read JSX, so .tsx goes through TypeScript's own
 * transpiler (already a dev dependency). Also resolves the web app's `@/`
 * alias and extensionless relative imports the way Next does.
 * Import this module before importing any component.
 */
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const WEB_ROOT = new URL('../../apps/web/', import.meta.url);
const EXTENSIONS = ['.tsx', '.ts'];

function withExtension(url: URL): string | null {
  const path = fileURLToPath(url);
  if (existsSync(path) && /\.[cm]?[jt]sx?$/.test(path)) return url.href;
  for (const ext of EXTENSIONS) if (existsSync(path + ext)) return pathToFileURL(path + ext).href;
  return null;
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@/')) {
      const href = withExtension(new URL(specifier.slice(2), WEB_ROOT));
      if (href) return { url: href, shortCircuit: true };
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
      const href = withExtension(new URL(specifier, context.parentURL));
      if (href) return { url: href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith('.tsx')) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
      fileName: fileURLToPath(url),
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: false },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});
