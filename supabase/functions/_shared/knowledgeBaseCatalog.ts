export const VALID_SYMPTOM_CODES = new Set<string>([
  'G01', 'G02', 'G03', 'G04', 'G05', 'G06', 'G07', 'G08', 'G09', 'G10',
  'G11', 'G12', 'G13', 'G14', 'G15', 'G16', 'G17', 'G18', 'G19', 'G20',
  'G21', 'G22', 'G23', 'G24', 'G25', 'G26', 'G27', 'G28', 'G29', 'G30',
  'T01', 'T02', 'T04', 'T06', 'T08', 'T09', 'T10', 'T11', 'T12', 'T13', 'T14',
]);

export const VALID_RULE_CODES = new Set<string>([
  'R01', 'R02', 'R03', 'R04', 'R05', 'R06', 'R07', 'R08', 'R09', 'R10',
  'R11', 'R12', 'R13', 'R14', 'R15', 'R16', 'R17', 'R18', 'R19',
]);

export const VALID_DIAGNOSIS_STATUSES = new Set<string>([
  'full_match',
  'partial_match',
  'no_match',
  'no_valid_symptoms',
]);

export const VALID_SEVERITIES = new Set<string>(['tinggi', 'sedang', 'rendah']);
