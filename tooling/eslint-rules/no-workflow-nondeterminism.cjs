/** Enforces activity boundaries around workflow-relevant nondeterminism. */

const path = require("node:path");
const CORE_ACTIVITY = path.resolve(__dirname, "../../packages/core/src/activity");
const CHILD_PROCESS_MODULES = new Set(["child_process", "node:child_process"]);
const ESCAPE_MARKER = "arbitra-determinism: allow";

module.exports = {
  meta: {
    type: "problem",
    docs: {
      description: "Require workflow nondeterminism to occur inside activity callbacks.",
    },
    schema: [],
    messages: {
      implicitLocale: "Use code-unit ordering or specify a locale. Default collation varies between machines.",
      outsideActivity:
        "{{operation}} is workflow-relevant nondeterminism in {{layer}}. " +
        "Invoke it inside an activity() callback so replay remains deterministic.",
    },
  },

  create(context) {
    const sourceCode = context.sourceCode ?? context.getSourceCode();
    const childProcessBindings = new Map();

    function layerName() {
      return context.getFilename().replace(/\\/g, "/");
    }

    function binding(id) {
      if (id?.type !== "Identifier") return null;
      for (let scope = sourceCode.getScope(id); scope; scope = scope.upper) {
        const variable = scope.set.get(id.name);
        if (variable) return variable;
      }
      return null;
    }

    function runtimeName(id) {
      const defs = binding(id)?.defs;
      if (defs?.length !== 1) return false;
      const declaration = defs[0].node;
      const file = path.resolve(layerName());
      if (declaration.type === "ClassDeclaration") {
        return id.name === "ActivityRuntime" && file === CORE_ACTIVITY + ".ts"
          && declaration.parent.type === "ExportNamedDeclaration";
      }
      if (declaration.type !== "ImportSpecifier" || declaration.imported.name !== "ActivityRuntime") return false;
      const specifier = declaration.parent.source.value;
      if (specifier === "@arbitra/core/activity.js") return true;
      if (!specifier.startsWith(".")) return false;
      const target = path.resolve(path.dirname(file), specifier);
      return target === CORE_ACTIVITY + ".js" || target === CORE_ACTIVITY + ".ts" || target === CORE_ACTIVITY;
    }

    function runtimeDeclaration(id, init) {
      const type = id.typeAnnotation?.typeAnnotation;
      return (type?.type === "TSTypeReference" && runtimeName(type.typeName))
        || (init?.type === "NewExpression" && runtimeName(init.callee));
    }

    function runtimeField(member) {
      if (member.object.type !== "ThisExpression" || member.computed) return false;
      // Arrows inherit this. An ordinary nested function has its own receiver.
      for (let owner = member.parent; owner; owner = owner.parent) {
        if (owner.type === "FunctionDeclaration" || owner.type === "StaticBlock") return false;
        if (owner.type === "FunctionExpression" && owner.parent.type !== "MethodDefinition") return false;
        if (owner.type !== "MethodDefinition" && owner.type !== "PropertyDefinition") continue;
        return owner.parent.body.some((field) => {
          if (field.static !== owner.static) return false;
          if (field.type === "PropertyDefinition" && !field.computed && field.key.type === member.property.type
            && field.key.name === member.property.name) return runtimeDeclaration(field, field.value);
          if (field.kind !== "constructor" || member.property.type !== "Identifier") return false;
          return field.value.params.some((param) => param.type === "TSParameterProperty"
            && param.parameter.name === member.property.name && runtimeDeclaration(param.parameter));
        });
      }
      return false;
    }

    function runtimeReceiver(receiver) {
      if (receiver.type === "MemberExpression") return runtimeField(receiver);
      const variable = binding(receiver);
      if (variable?.defs.length !== 1 || variable.references.some((ref) => ref.isWrite() && !ref.init)) return false;
      const def = variable.defs[0];
      if (def.type === "Variable" && def.node.id.type === "Identifier") {
        return runtimeDeclaration(def.node.id, def.node.init);
      }
      return def.type === "Parameter" && runtimeDeclaration(def.name);
    }

    function isActivityCall(node) {
      if (node?.type !== "CallExpression") return false;
      const method = node.callee;
      return method.type === "MemberExpression" && !method.computed
        && method.property.type === "Identifier" && method.property.name === "activity"
        && runtimeReceiver(method.object);
    }

    function isInsideActivityCallback(node) {
      for (let current = node.parent; current; current = current.parent) {
        if (
          ["ArrowFunctionExpression", "FunctionExpression"].includes(current.type)
          && isActivityCall(current.parent)
          && current.parent.arguments[1] === current
        ) {
          return true;
        }
      }
      return false;
    }

    function hasEscapeMarker(node) {
      const comments = sourceCode.getAllComments();
      const startLine = node.loc?.start.line;
      if (startLine === undefined) return false;
      return comments.some((comment) =>
        comment.value.includes(ESCAPE_MARKER)
        && comment.loc.end.line >= startLine - 1
        && comment.loc.end.line <= startLine,
      );
    }

    // Even activity results may carry the chosen order into persisted data.
    function checkLocale(node) {
      const member = node.callee;
      if (member.type !== "MemberExpression") return;
      const name = member.computed ? member.property.value : member.property.name;
      let locale;
      if (name === "localeCompare") locale = node.arguments[1];
      else if (name === "Collator" && member.object.type === "Identifier" && member.object.name === "Intl") {
        locale = node.arguments[0];
      } else return;
      if (!locale || (locale.type === "Identifier" && locale.name === "undefined")
        || (locale.type === "UnaryExpression" && locale.operator === "void")) {
        context.report({ node, messageId: "implicitLocale" });
      }
    }

    function report(node, operation) {
      if (isInsideActivityCallback(node) || hasEscapeMarker(node)) return;
      context.report({
        node,
        messageId: "outsideActivity",
        data: { operation, layer: layerName() },
      });
    }

    function rememberChildProcessImport(node) {
      if (!CHILD_PROCESS_MODULES.has(node.source.value)) return;
      for (const specifier of node.specifiers) {
        childProcessBindings.set(
          specifier.local.name,
          specifier.type === "ImportNamespaceSpecifier" ? "namespace" : "callable",
        );
      }
    }

    function rememberChildProcessRequire(node) {
      if (node.id.type !== "Identifier" || node.init?.type !== "CallExpression") return;
      const [argument] = node.init.arguments;
      if (
        node.init.callee.type === "Identifier" && node.init.callee.name === "require"
        && argument?.type === "Literal" && CHILD_PROCESS_MODULES.has(argument.value)
      ) {
        childProcessBindings.set(node.id.name, "namespace");
      }
    }

    function childProcessOperation(node) {
      if (node.callee.type === "Identifier" && childProcessBindings.get(node.callee.name) === "callable") {
        return `child_process.${node.callee.name}()`;
      }
      if (
        node.callee.type === "MemberExpression" && node.callee.object.type === "Identifier"
        && childProcessBindings.get(node.callee.object.name) === "namespace"
      ) {
        const method = node.callee.computed
          ? sourceCode.getText(node.callee.property)
          : node.callee.property.name;
        return `child_process.${method}()`;
      }
      return null;
    }

    return {
      ImportDeclaration: rememberChildProcessImport,
      VariableDeclarator: rememberChildProcessRequire,
      NewExpression(node) {
        checkLocale(node);
        if (node.callee.type === "Identifier" && node.callee.name === "Date" && node.arguments.length === 0) {
          report(node, "new Date()");
        }
      },
      CallExpression(node) {
        checkLocale(node);
        if (
          node.callee.type === "MemberExpression" && !node.callee.computed
          && node.callee.object.type === "Identifier" && node.callee.object.name === "Date"
          && node.callee.property.type === "Identifier" && node.callee.property.name === "now"
        ) {
          report(node, "Date.now()");
          return;
        }
        if (
          node.callee.type === "MemberExpression" && !node.callee.computed
          && node.callee.object.type === "Identifier" && node.callee.object.name === "Math"
          && node.callee.property.type === "Identifier" && node.callee.property.name === "random"
        ) {
          report(node, "Math.random()");
          return;
        }
        if (node.callee.type === "Identifier" && node.callee.name === "fetch") {
          report(node, "fetch()");
          return;
        }
        const operation = childProcessOperation(node);
        if (operation !== null) report(node, operation);
      },
    };
  },
};
