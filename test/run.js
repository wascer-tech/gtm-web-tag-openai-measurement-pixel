// Roda os cenarios do bloco ___TESTS___ do template.tpl fora do navegador.
//
// Este template ja esta publicado na galeria, e o bloco foi escrito no escuro:
// o Tag Manager rodava, a gente nao. O shim aqui e o do sandbox **web**, o
// mesmo do tiktok-pixel.
const fs = require('fs');
const path = require('path');
const { runTagScenarios } = require('./gtm-tests');
const { extractJs } = require('./sandbox');

const ROOT = path.join(__dirname, '..');
const TPL = fs.readFileSync(path.join(ROOT, 'template.tpl'), 'utf8');

const results = runTagScenarios(extractJs(TPL), TPL);
let fail = 0;

results.forEach((scenario) => {
  if (scenario.ok) return;
  fail++;
  console.log('  FALHOU  ' + scenario.name);
  console.log('     ' + scenario.error);
});

console.log('');
console.log(
  (fail === 0 ? 'OK' : 'FALHAS') +
    '  ' +
    (results.length - fail) +
    ' cenarios passaram, ' +
    fail +
    ' falharam'
);
process.exit(fail === 0 ? 0 : 1);
