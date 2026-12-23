import { JsonReporter } from "vitest/node";
import { redactReportJson } from "./run-local-nightly.mjs";

export default class NightlyJsonReporter extends JsonReporter {
  async writeReport(report) {
    await super.writeReport(redactReportJson(report));
  }
}
