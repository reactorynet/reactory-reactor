import { field } from '../projectPanels/ui';

// No defaults: a risk level or classification nobody recorded must not read as one.
const schema: Reactory.Schema.AnySchema = {
  type: 'object',
  properties: {
    riskLevel: field.text('Risk level'),
    dataClassification: field.text('Data classification'),
    vulnerabilityStatus: field.text('Vulnerability status'),
    dependenciesWithKnownVulnerabilities: field.number('Dependencies with known vulnerabilities'),
    lastSecurityReview: field.date('Last security review'),
    complianceTags: { type: 'array', title: 'Compliance', items: { type: 'string' } },
    encryptionAtRest: field.flag('Encrypted at rest'),
    encryptionInTransit: field.flag('Encrypted in transit'),
    securityPoliciesUrl: field.text('Security policies'),
    vulnerabilityReportUrl: field.text('Vulnerability report'),
    securityContact: field.person('Security contact'),
    securityNotes: field.text('Notes'),
  },
};

export default schema;
