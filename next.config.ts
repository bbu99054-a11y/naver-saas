import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [
          {
            type: "host",
            value: "crop.postsyncapp.com",
          },
        ],
        destination: "https://www.postsyncapp.com/place",
        permanent: true,
      },
      {
        source: "/:path*",
        has: [
          {
            type: "host",
            value: "tools.postsyncapp.com",
          },
        ],
        destination: "https://www.postsyncapp.com/tools",
        permanent: true,
      },
      {
        source: "/tools/adcheck",
        destination: "/adcheck",
        permanent: true,
      },
      {
        source: "/thumbscan",
        destination: "/place",
        permanent: true,
      },
      // 4 legacy non-place tools -> /place
      { source: "/convert", destination: "/place", permanent: true },
      { source: "/convert.html", destination: "/place", permanent: true },
      { source: "/crop", destination: "/place", permanent: true },
      { source: "/crop.html", destination: "/place", permanent: true },
      { source: "/byte", destination: "/place", permanent: true },
      { source: "/byte.html", destination: "/place", permanent: true },
      { source: "/hwpx", destination: "/place", permanent: true },
      { source: "/hwpx.html", destination: "/place", permanent: true },
      // 3 consolidated duplicate place posts
      {
        source: "/blog/naver-place-save-count-boost",
        destination: "/blog/naver-map-save-count-growth-strategy",
        permanent: true,
      },
      {
        source: "/blog/place-news-update-frequency",
        destination: "/blog/smart-place-news-post-seo-algorithm-guide",
        permanent: true,
      },
      {
        source: "/blog/naver-place-rank-check-how-to-guide",
        destination: "/blog/naver-place-rank-checker-free",
        permanent: true,
      },
      // 19 legacy non-place blog posts -> SmartPlace equivalents
      {
        source: "/blog/hospital-medical-blog-c-rank-algorithm-secrets",
        destination: "/place/clinic",
        permanent: true,
      },
      {
        source: "/blog/medical-ad-law-violation-penalty-guide",
        destination: "/place/clinic",
        permanent: true,
      },
      {
        source: "/blog/why-lawyers-fail-at-naver-blog",
        destination: "/place/lawyer",
        permanent: true,
      },
      {
        source: "/blog/lawyer-blog-agency-risk-fine-penalty",
        destination: "/place/lawyer",
        permanent: true,
      },
      {
        source: "/blog/google-ai-search-sge-lawyer-marketing-revolution",
        destination: "/place/lawyer",
        permanent: true,
      },
      {
        source: "/blog/lawyer-advertising-compliance-case-study-2026",
        destination: "/place/lawyer",
        permanent: true,
      },
      {
        source: "/blog/tax-accountant-blog-agency-warning-signs",
        destination: "/place/tax",
        permanent: true,
      },
      {
        source: "/blog/tax-accountant-first-year-blog-mistakes",
        destination: "/place/tax",
        permanent: true,
      },
      {
        source: "/blog/tax-accountant-inheritance-gift-tax-blog-strategy",
        destination: "/place/tax",
        permanent: true,
      },
      {
        source: "/blog/tax-accountant-tax-audit-lead-magnet-system",
        destination: "/place/tax",
        permanent: true,
      },
      {
        source: "/blog/ai-marketing-saas-14-day-case-study-revenue-3x",
        destination: "/place",
        permanent: true,
      },
      {
        source: "/blog/factory-style-blog-post-ruining-expert-brand",
        destination: "/blog",
        permanent: true,
      },
      {
        source: "/blog/labor-attorney-marketing-agency-cost-truth",
        destination: "/blog",
        permanent: true,
      },
      {
        source: "/blog/administrative-scrivener-blog-traffic-vs-clients",
        destination: "/blog",
        permanent: true,
      },
      {
        source: "/blog/agency-staff-turnover-effect-on-professional-sales",
        destination: "/blog",
        permanent: true,
      },
      {
        source: "/blog/long-tail-keyword-strategy-for-professionals",
        destination: "/blog",
        permanent: true,
      },
      {
        source: "/blog/labor-attorney-corporate-advisory-contract-inbound",
        destination: "/blog",
        permanent: true,
      },
      {
        source: "/blog/google-ai-overviews-geo-answer-first-schema",
        destination: "/blog",
        permanent: true,
      },
      {
        source: "/blog/naver-smartblock-google-geo-professional-survival-2026",
        destination: "/blog",
        permanent: true,
      },
      {
        source: "/seo-check",
        destination: "/place",
        permanent: true,
      },
      {
        source: "/login",
        destination: "/place",
        permanent: true,
      },
      {
        source: "/dashboard/:path*",
        destination: "/place",
        permanent: true,
      },
      {
        source: "/pricing",
        destination: "/place",
        permanent: true,
      },
      {
        source: "/consult",
        destination: "/place",
        permanent: true,
      },
      {
        source: "/onboarding",
        destination: "/place",
        permanent: true,
      },
    ];
  },
  async rewrites() {
    return {
      beforeFiles: [
        { source: "/adcheck", destination: "/adcheck.html" },
        { source: "/place", destination: "/place.html" },
        { source: "/reply", destination: "/reply.html" },
        { source: "/utm", destination: "/utm.html" },
      ],
      afterFiles: [
        { source: "/place", destination: "/place.html" },
        { source: "/reply", destination: "/reply.html" },
        { source: "/adcheck", destination: "/adcheck.html" },
        { source: "/utm", destination: "/utm.html" },
      ],
    };
  },
};

export default nextConfig;
