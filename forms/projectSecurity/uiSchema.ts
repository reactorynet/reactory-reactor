import { link, panel, personCard, stat, when, width, yesNo } from '../projectPanels/ui';

const words = '${formData ? formData.replace(/_/g, " ").toLowerCase() : "Not recorded"}';

const uiSchema = panel(
  {
    riskLevel: width(4, 6),
    dataClassification: width(4, 6),
    vulnerabilityStatus: width(4, 6),
    dependenciesWithKnownVulnerabilities: width(4, 6),
    lastSecurityReview: width(4, 6),
    complianceTags: width(4, 6),
    encryptionAtRest: width(4, 6),
    encryptionInTransit: width(4, 6),
    securityPoliciesUrl: width(4, 6),
    vulnerabilityReportUrl: width(4, 6),
    securityContact: width(4),
    securityNotes: width(8),
  },
  {
    riskLevel: stat('shield', words),
    dataClassification: stat('lock', words),
    vulnerabilityStatus: stat('bug_report', words),
    dependenciesWithKnownVulnerabilities: stat('inventory_2', '${typeof formData === "number" ? formData : "Not recorded"}'),
    lastSecurityReview: when('event', 'Not recorded'),
    complianceTags: stat('verified', '${(formData || []).join(", ") || "None recorded"}'),
    encryptionAtRest: yesNo('storage', 'Encrypted at rest'),
    encryptionInTransit: yesNo('sync_lock', 'Encrypted in transit'),
    securityPoliciesUrl: link('policy', 'Open policies', 'Not recorded'),
    vulnerabilityReportUrl: link('assessment', 'Open report', 'Not recorded'),
    securityContact: personCard('Security contact'),
    securityNotes: {
      'ui:widget': 'LabelWidget',
      'ui:options': { variant: 'body1', format: '${formData || "No notes"}' },
    },
  },
);

export default uiSchema;
