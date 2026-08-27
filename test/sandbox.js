const crypto = require('crypto');

// Shim das APIs do sandbox do GTM **web**, para rodar o template fora do
// navegador. O de servidor nao serve aqui: web tem window, dataLayer, injecao
// de script e as APIs de consentimento, e nao tem nada de cookie de request.
//
// Duas escolhas deste shim existem para pegar bug, nao para facilitar:
//
// 1. `copyFromWindow` devolve **copia** de objeto e array, como o do GTM. Quem
//    le, altera e nao grava de volta com setInWindow perde a alteracao. E o
//    detalhe que decide se a fila do pixel funciona antes do SDK carregar.
// 2. `injectScript` deduplica por cacheToken, entao injetar duas vezes na
//    mesma pagina nao carrega dois scripts, e o onSuccess e chamado do mesmo
//    jeito.

function getType(v) {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function makeString(v) {
  return String(v);
}

// Copia estrutural: primitivo vai direto, funcao vai por referencia (o GTM
// devolve a funcao chamavel), objeto e array viram copia rasa das proprias
// chaves, inclusive as chaves extras penduradas num array.
function copyValue(value) {
  const type = getType(value);
  if (type === 'array') {
    const out = [];
    value.forEach((item) => out.push(copyValue(item)));
    Object.keys(value).forEach((key) => {
      if (String(Number(key)) !== key) out[key] = copyValue(value[key]);
    });
    return out;
  }
  if (type === 'object') {
    const out = {};
    Object.keys(value).forEach((key) => {
      out[key] = copyValue(value[key]);
    });
    return out;
  }
  return value;
}

function readPath(root, path) {
  const parts = path.split('.');
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    if (current === undefined || current === null) return undefined;
    current = current[parts[i]];
  }
  return current;
}

function writePath(root, path, value) {
  const parts = path.split('.');
  let current = root;
  for (let i = 0; i < parts.length - 1; i++) {
    if (getType(current[parts[i]]) !== 'object' && getType(current[parts[i]]) !== 'array') {
      current[parts[i]] = {};
    }
    current = current[parts[i]];
  }
  current[parts[parts.length - 1]] = value;
}

function createSandbox(env) {
  env = env || {};
  const win = env.window || {};
  const dataLayer = env.dataLayer || {};
  const consent = env.consent || {};
  // O templateStorage do GTM vive na pagina, nao na execucao da tag. Quem quer
  // testar duas tags na mesma pagina passa o mesmo objeto nas duas.
  const storage = env.storage || {};

  const captured = {
    scripts: [],
    logs: [],
    consentListeners: [],
    window: win,
    storage: storage
  };

  const api = {
    getType,
    makeString,
    makeNumber: (v) => Number(v),
    makeInteger: (v) => {
      const n = Number(v);
      return n < 0 ? Math.ceil(n) : Math.floor(n);
    },
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    Math: {
      abs: Math.abs,
      ceil: Math.ceil,
      floor: Math.floor,
      round: Math.round,
      max: Math.max,
      min: Math.min,
      pow: Math.pow,
      sqrt: Math.sqrt
    },
    Object: {
      keys: (o) => Object.keys(o),
      values: (o) => Object.values(o),
      entries: (o) => Object.entries(o),
      freeze: (o) => Object.freeze(o),
      delete: (o, key) => {
        delete o[key];
      }
    },
    encodeUriComponent: (v) => encodeURIComponent(v),
    decodeUriComponent: (v) => {
      try {
        return decodeURIComponent(v);
      } catch (e) {
        return v;
      }
    },
    getTimestampMillis: () => env.nowMillis || 1787767200123,
    logToConsole: (...args) => {
      captured.logs.push(args);
      if (env.verbose) console.log('   [log]', ...args);
    },

    // ---- window ----
    copyFromWindow: (key) => copyValue(readPath(win, key)),
    setInWindow: (key, value, overrideExisting) => {
      const current = readPath(win, key);
      if (current !== undefined && !overrideExisting) return false;
      writePath(win, key, value);
      return true;
    },
    callInWindow: (path, ...args) => {
      const fn = readPath(win, path);
      if (getType(fn) !== 'function') {
        throw new Error('callInWindow: ' + path + ' nao e funcao');
      }
      const parts = path.split('.');
      const owner = parts.length > 1 ? readPath(win, parts.slice(0, -1).join('.')) : win;
      return fn.apply(owner, args);
    },
    createArgumentsQueue: (fnKey, arrayKey) => {
      const queue = readPath(win, arrayKey) || [];
      writePath(win, arrayKey, queue);
      const fn = function () {
        const args = [];
        for (let i = 0; i < arguments.length; i++) args.push(arguments[i]);
        queue.push(args);
      };
      writePath(win, fnKey, fn);
      return fn;
    },

    // ---- dataLayer ----
    copyFromDataLayer: (key) => copyValue(readPath(dataLayer, key)),
    makeTableMap: (rows, keyColumn, valueColumn) => {
      if (getType(rows) !== 'array' || rows.length === 0) return undefined;
      const out = {};
      rows.forEach((row) => {
        if (row && row[keyColumn] !== undefined) out[row[keyColumn]] = row[valueColumn];
      });
      return out;
    },

    // ---- script ----
    // O GTM guarda o cacheToken: pedir de novo nao carrega outra vez, e o
    // onSuccess e chamado do mesmo jeito.
    injectScript: (url, onSuccess, onFailure, cacheToken) => {
      const alreadyLoaded =
        cacheToken !== undefined && captured.scripts.some((s) => s.cacheToken === cacheToken);

      if (!alreadyLoaded) {
        captured.scripts.push({ url: url, cacheToken: cacheToken });
        if (env.scriptFails) {
          if (onFailure) onFailure();
          return;
        }
        // O SDK de verdade acorda aqui e come a fila que a tag deixou.
        if (env.onScript) env.onScript(url, win);
      }
      if (onSuccess) onSuccess();
    },

    // sha256 do sandbox web e assincrono, com callback de sucesso e de falha.
    sha256: (input, onSuccess, onFailure, options) => {
      try {
        const hex = crypto.createHash('sha256').update(input, 'utf8').digest('hex');
        onSuccess(
          options && options.outputEncoding === 'base64'
            ? Buffer.from(hex, 'hex').toString('base64')
            : hex
        );
      } catch (e) {
        if (onFailure) onFailure(e);
      }
    },

    // ---- consentimento ----
    isConsentGranted: (type) => consent[type] === 'granted' || consent[type] === true,
    addConsentListener: (type, listener) => {
      captured.consentListeners.push({ type: type, listener: listener });
    },

    // ---- armazenamento do template ----
    templateStorage: {
      getItem: (key) => (key in storage ? storage[key] : null),
      setItem: (key, value) => {
        storage[key] = value;
      },
      removeItem: (key) => {
        delete storage[key];
      },
      clear: () => {
        Object.keys(storage).forEach((key) => delete storage[key]);
      }
    }
  };

  // mock(nome, valor) do bloco ___TESTS___. Funcao entra como esta. Valor cru
  // entra como esta quando a API e um objeto, tipo templateStorage, e vira
  // funcao que devolve o valor quando a API e uma funcao, tipo getAllEventData.
  Object.keys(env.mocks || {}).forEach((name) => {
    const replacement = env.mocks[name];
    if (typeof replacement === 'function' || typeof api[name] !== 'function') {
      api[name] = replacement;
    } else {
      api[name] = () => replacement;
    }
  });

  return { api, captured };
}

// Roda o template como o GTM roda: `require` e `data` injetados, com
// gtmOnSuccess e gtmOnFailure observados.
function runTemplate(source, data, env) {
  const { api, captured } = createSandbox(env);
  const result = { success: false, failure: false, captured };

  const fakeRequire = (name) => {
    if (!(name in api)) throw new Error('API nao disponivel no sandbox: ' + name);
    return api[name];
  };

  const tagData = Object.assign({}, data, {
    gtmOnSuccess: () => {
      result.success = true;
    },
    gtmOnFailure: () => {
      result.failure = true;
    }
  });

  try {
    new Function('require', 'data', source)(fakeRequire, tagData);
  } catch (e) {
    result.error = e;
  }
  return result;
}

// O gtm-tests.js e compartilhado entre os templates e usa esta porta para
// variavel. Container web ainda nao tem variavel nossa, mas o contrato fica.
function runVariable(source, data, env) {
  const { api, captured } = createSandbox(env || {});
  const fakeRequire = (name) => {
    if (!(name in api)) throw new Error('API nao disponivel no sandbox: ' + name);
    return api[name];
  };
  return {
    value: new Function('require', 'data', source)(fakeRequire, Object.assign({}, data)),
    captured
  };
}

function extractJs(tpl) {
  const marker = '___SANDBOXED_JS_FOR_WEB_TEMPLATE___';
  const start = tpl.indexOf(marker);
  if (start === -1) throw new Error('bloco nao encontrado: ' + marker);
  const rest = tpl.slice(start + marker.length);
  const end = rest.search(/^___[A-Z_]+___$/m);
  return end === -1 ? rest : rest.slice(0, end);
}

module.exports = { runTemplate, runVariable, createSandbox, extractJs, getType, copyValue };
