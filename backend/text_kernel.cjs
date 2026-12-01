/** Format legacy text with the same streaming decoder and RX/TX ownership as browser export. */
const { createTextExportProcessor } = require('../captureExport');

function runTextExport(task) {
    const processor = createTextExportProcessor(task), chunks = [];
    for (const record of task.records) for (const text of processor.write(record)) chunks.push(text);
    if (task.final) for (const text of processor.finish()) chunks.push(text);
    return { text: chunks.join(''), state: processor.snapshot() };
}

module.exports = { runTextExport };
