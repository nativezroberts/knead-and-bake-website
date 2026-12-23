/**
 * Opens the printable order checklists in a new tab.
 * Same PDF code as the emailed copies. scripts/build.js bundles it with pdfkit, and
 * admin.js loads it only when Print is clicked.
 */
import Helvetica from 'pdfkit/standard-fonts/Helvetica';
import HelveticaBold from 'pdfkit/standard-fonts/HelveticaBold';
import TimesBold from 'pdfkit/standard-fonts/TimesBold';
import { buildPrintPdf, registerStdFonts } from '../../infra/lambda/scheduler/order-checklist.mjs';

registerStdFonts(Helvetica, HelveticaBold, TimesBold);

export async function printChecklists(tab, input) {
  const res = await fetch('/images/logo-badge-192.png');
  if (!res.ok) throw new Error('Could not load the logo.');
  const bytes = await buildPrintPdf({ ...input, logo: await res.arrayBuffer() });
  tab.location.replace(URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' })));
}
