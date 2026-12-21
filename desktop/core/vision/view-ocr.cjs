'use strict';

const path = require('node:path');
const { createWorker, PSM } = require('tesseract.js');

function createLocalOcr() {
  const workers = new Map();
  async function readText(image, { language, textMode }) {
    if (!workers.has(language)) {
      const model = language === 'eng'
        ? require.resolve('@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz')
        : require.resolve('@tesseract.js-data/chi_sim/4.0.0_best_int/chi_sim.traineddata.gz');
      workers.set(language, createWorker(language, 1, {
        langPath: path.dirname(model),
        cacheMethod: 'none', errorHandler: () => {},
      }).catch(error => {
        workers.delete(language);
        throw error;
      }));
    }
    const worker = await workers.get(language);
    await worker.setParameters({
      tessedit_pageseg_mode: textMode === 'sparse' ? PSM.SPARSE_TEXT : PSM.SINGLE_LINE,
      user_defined_dpi: '120',
    });
    const { data } = await worker.recognize(image, {}, { blocks: true, text: false });
    return (data.blocks ?? []).flatMap(block => block.paragraphs.flatMap(paragraph => paragraph.lines));
  }
  return { readText };
}

module.exports = { createLocalOcr };
