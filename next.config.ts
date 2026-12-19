import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  // PDFKit loads its standard fonts with runtime requires that bundling and
  // serverless file tracing do not follow.
  serverExternalPackages: ["pdfkit"],
  outputFileTracingIncludes: {
    "/api/admin/reconciliation/export": ["./node_modules/pdfkit/js/**/*"],
  },
};

export default config;
