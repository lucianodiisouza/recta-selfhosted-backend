/**
 * Guards the response schemas against the payloads the handlers really send.
 *
 * Fastify serializes a response with its declared schema. When a route declares
 * `data: { type: 'object', additionalProperties: true }` but sends an array, the array comes out
 * as an indexed object ({"0": {...}, "1": {...}}), which iOS and the web cannot decode
 * (GET /transactions/by-category shipped like that). This test reads every `data` a route sends
 * (`reply.send({ data })` / `return { data }`) with the TypeScript checker and compares its type
 * with the route's declared `data` schema type.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

interface SentData {
  route: string;
  where: string;
  schemaType: string | null;
  kinds: Set<string>;
}

function collectSentData(): SentData[] {
  const root = path.resolve(import.meta.dirname, '..', '..');
  const configPath = path.join(root, 'tsconfig.json');
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: () => undefined,
  });
  assert.ok(parsed, 'tsconfig.json parses');
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const checker = program.getTypeChecker();
  const out: SentData[] = [];

  for (const sf of program.getSourceFiles()) {
    if (!/modules\/[^/]+\/[^/]+\.routes\.ts$/.test(sf.fileName)) continue;
    const moduleName = path.basename(path.dirname(sf.fileName));

    const enclosingRoute = (node: ts.Node): ts.CallExpression | null => {
      for (let n: ts.Node | undefined = node; n; n = n.parent) {
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          METHODS.has(n.expression.name.text) &&
          n.expression.expression.getText(sf) === 'app'
        ) {
          return n;
        }
      }
      return null;
    };

    const kindsOf = (type: ts.Type): Set<string> => {
      const parts = type.isUnion() ? type.types : [type];
      return new Set(
        parts.map((t) => {
          if (checker.isArrayType(t) || checker.isTupleType(t)) return 'array';
          if (t.flags & ts.TypeFlags.Null) return 'null';
          if (t.flags & ts.TypeFlags.Undefined) return 'undefined';
          if (t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike)) return 'primitive';
          if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return 'any';
          return 'object';
        })
      );
    };

    const visit = (node: ts.Node) => {
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(sf) === 'data' &&
        ts.isObjectLiteralExpression(node.parent)
      ) {
        const holder = node.parent.parent;
        const isSent =
          (ts.isCallExpression(holder) && /\.send$/.test(holder.expression.getText(sf))) || ts.isReturnStatement(holder);
        const route = isSent ? enclosingRoute(node) : null;
        if (route) {
          const method = (route.expression as ts.PropertyAccessExpression).name.text.toUpperCase();
          const url = route.arguments[0] && ts.isStringLiteral(route.arguments[0]) ? route.arguments[0].text : '?';
          const schemaText = route.arguments[1]?.getText(sf) ?? '';
          const m = schemaText.match(/data:\s*\{\s*type:\s*(\[[^\]]*\]|'[^']+')/);
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          out.push({
            route: `${method} /${moduleName}${url === '/' ? '' : url}`,
            where: `${moduleName}.routes.ts:${line + 1}`,
            schemaType: m ? m[1] : null,
            kinds: kindsOf(checker.getTypeAtLocation(node.initializer)),
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

test('every route sends `data` in the shape its response schema declares', () => {
  const sent = collectSentData();
  assert.ok(sent.length > 50, `found ${sent.length} responses (expected the whole API)`);

  const problems: string[] = [];
  for (const s of sent) {
    const kinds = [...s.kinds].join('|');
    if (s.schemaType === "'object'" && [...s.kinds].some((k) => k !== 'object')) {
      problems.push(`${s.route} (${s.where}) declares data as object but sends ${kinds}`);
    }
    if (s.schemaType === "'array'" && [...s.kinds].some((k) => k !== 'array')) {
      problems.push(`${s.route} (${s.where}) declares data as array but sends ${kinds}`);
    }
  }
  assert.deepEqual(problems, []);

  // The route that shipped as an indexed object stays an array.
  const byCategory = sent.find((s) => s.route === 'GET /transactions/by-category');
  assert.equal(byCategory?.schemaType, "'array'");
  assert.deepEqual([...byCategory!.kinds], ['array']);

  // OAuth connections (web Settings > Integrations) are a list.
  const connections = sent.find((s) => s.route === 'GET /oauth/connections');
  assert.equal(connections?.schemaType, "'array'");
});
