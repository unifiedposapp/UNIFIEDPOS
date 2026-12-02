// Complete ISO 4217 currency catalog — every ACTIVE code from the SIX
// Interbank Clearing list (all ~160 national/legal-tender currencies plus
// the supranational, units-of-account and precious-metal codes).
// Used by Settings/Register so any currency in the world can be selected.
export interface CurrencyInfo {
  code: string;        // ISO 4217 alpha-3
  numeric: string;     // ISO 4217 numeric code (3 digits)
  decimals: number;    // minor unit (exponent); -1 = not applicable
  name: string;        // official currency name
  symbol?: string;     // common symbol (best effort)
  countries: string[]; // ISO 3166-1 alpha-2 where it is legal tender
  special?: boolean;   // supranational / unit-of-account / metal code
}

export const CURRENCIES: CurrencyInfo[] = [
  { code: 'AED', numeric: '784', decimals: 2, name: 'UAE Dirham', symbol: 'د.إ', countries: ['AE'] },
  { code: 'AFN', numeric: '971', decimals: 2, name: 'Afghani', symbol: '؋', countries: ['AF'] },
  { code: 'ALL', numeric: '008', decimals: 2, name: 'Lek', symbol: 'L', countries: ['AL'] },
  { code: 'AMD', numeric: '051', decimals: 2, name: 'Armenian Dram', symbol: '֏', countries: ['AM'] },
  { code: 'ANG', numeric: '532', decimals: 2, name: 'Netherlands Antillean Guilder', symbol: 'ƒ', countries: ['CW', 'SX'] },
  { code: 'AOA', numeric: '973', decimals: 2, name: 'Kwanza', symbol: 'Kz', countries: ['AO'] },
  { code: 'ARS', numeric: '032', decimals: 2, name: 'Argentine Peso', symbol: '$', countries: ['AR'] },
  { code: 'AUD', numeric: '036', decimals: 2, name: 'Australian Dollar', symbol: '$', countries: ['AU', 'CC', 'CX', 'HM', 'KI', 'NF', 'NR', 'TV'] },
  { code: 'AWG', numeric: '533', decimals: 2, name: 'Aruban Florin', symbol: 'ƒ', countries: ['AW'] },
  { code: 'AZN', numeric: '944', decimals: 2, name: 'Azerbaijan Manat', symbol: '₼', countries: ['AZ'] },
  { code: 'BAM', numeric: '977', decimals: 2, name: 'Convertible Mark', symbol: 'KM', countries: ['BA'] },
  { code: 'BBD', numeric: '052', decimals: 2, name: 'Barbados Dollar', symbol: '$', countries: ['BB'] },
  { code: 'BDT', numeric: '050', decimals: 2, name: 'Taka', symbol: '৳', countries: ['BD'] },
  { code: 'BGN', numeric: '975', decimals: 2, name: 'Bulgarian Lev', symbol: 'лв', countries: ['BG'] },
  { code: 'BHD', numeric: '048', decimals: 3, name: 'Bahraini Dinar', symbol: '.د.ب', countries: ['BH'] },
  { code: 'BIF', numeric: '108', decimals: 0, name: 'Burundi Franc', symbol: 'Fr', countries: ['BI'] },
  { code: 'BMD', numeric: '060', decimals: 2, name: 'Bermudian Dollar', symbol: '$', countries: ['BM'] },
  { code: 'BND', numeric: '096', decimals: 2, name: 'Brunei Dollar', symbol: '$', countries: ['BN'] },
  { code: 'BOB', numeric: '068', decimals: 2, name: 'Boliviano', symbol: 'Bs.', countries: ['BO'] },
  { code: 'BOV', numeric: '984', decimals: 2, name: 'Mvdol (funds code)', countries: ['BO'], special: true },
  { code: 'BRL', numeric: '986', decimals: 2, name: 'Brazilian Real', symbol: 'R$', countries: ['BR'] },
  { code: 'BSD', numeric: '044', decimals: 2, name: 'Bahamian Dollar', symbol: '$', countries: ['BS'] },
  { code: 'BTN', numeric: '064', decimals: 2, name: 'Ngultrum', symbol: 'Nu.', countries: ['BT'] },
  { code: 'BWP', numeric: '072', decimals: 2, name: 'Pula', symbol: 'P', countries: ['BW'] },
  { code: 'BYN', numeric: '933', decimals: 2, name: 'Belarusian Ruble', symbol: 'Br', countries: ['BY'] },
  { code: 'BZD', numeric: '084', decimals: 2, name: 'Belize Dollar', symbol: '$', countries: ['BZ'] },
  { code: 'CAD', numeric: '124', decimals: 2, name: 'Canadian Dollar', symbol: '$', countries: ['CA'] },
  { code: 'CDF', numeric: '976', decimals: 2, name: 'Congolese Franc', symbol: 'Fr', countries: ['CD'] },
  { code: 'CHE', numeric: '947', decimals: 2, name: 'WIR Euro (funds code)', countries: ['CH'], special: true },
  { code: 'CHF', numeric: '756', decimals: 2, name: 'Swiss Franc', symbol: 'Fr', countries: ['CH', 'LI'] },
  { code: 'CHW', numeric: '948', decimals: 2, name: 'WIR Franc (funds code)', countries: ['CH'], special: true },
  { code: 'CLF', numeric: '990', decimals: 4, name: 'Unidad de Fomento (funds code)', countries: ['CL'], special: true },
  { code: 'CLP', numeric: '152', decimals: 0, name: 'Chilean Peso', symbol: '$', countries: ['CL'] },
  { code: 'CNY', numeric: '156', decimals: 2, name: 'Yuan Renminbi', symbol: '¥', countries: ['CN'] },
  { code: 'COP', numeric: '170', decimals: 2, name: 'Colombian Peso', symbol: '$', countries: ['CO'] },
  { code: 'COU', numeric: '970', decimals: 2, name: 'Unidad de Valor Real (funds code)', countries: ['CO'], special: true },
  { code: 'CRC', numeric: '188', decimals: 2, name: 'Costa Rican Colon', symbol: '₡', countries: ['CR'] },
  { code: 'CUC', numeric: '931', decimals: 2, name: 'Peso Convertible', symbol: '$', countries: ['CU'] },
  { code: 'CUP', numeric: '192', decimals: 2, name: 'Cuban Peso', symbol: '$', countries: ['CU'] },
  { code: 'CVE', numeric: '132', decimals: 2, name: 'Cabo Verde Escudo', symbol: '$', countries: ['CV'] },
  { code: 'CZK', numeric: '203', decimals: 2, name: 'Czech Koruna', symbol: 'Kč', countries: ['CZ'] },
  { code: 'DJF', numeric: '262', decimals: 0, name: 'Djibouti Franc', symbol: 'Fr', countries: ['DJ'] },
  { code: 'DKK', numeric: '208', decimals: 2, name: 'Danish Krone', symbol: 'kr', countries: ['DK', 'FO', 'GL'] },
  { code: 'DOP', numeric: '214', decimals: 2, name: 'Dominican Peso', symbol: '$', countries: ['DO'] },
  { code: 'DZD', numeric: '012', decimals: 2, name: 'Algerian Dinar', symbol: 'د.ج', countries: ['DZ'] },
  { code: 'EGP', numeric: '818', decimals: 2, name: 'Egyptian Pound', symbol: '£', countries: ['EG'] },
  { code: 'ERN', numeric: '232', decimals: 2, name: 'Nakfa', symbol: 'Nfk', countries: ['ER'] },
  { code: 'ETB', numeric: '230', decimals: 2, name: 'Ethiopian Birr', symbol: 'Br', countries: ['ET'] },
  { code: 'EUR', numeric: '978', decimals: 2, name: 'Euro', symbol: '€', countries: ['AD', 'AT', 'AX', 'BE', 'BL', 'CY', 'DE', 'EE', 'ES', 'FI', 'FR', 'GF', 'GP', 'GR', 'HR', 'IE', 'IT', 'LT', 'LU', 'LV', 'MC', 'ME', 'MF', 'MQ', 'MT', 'NL', 'PM', 'PT', 'RE', 'SI', 'SK', 'SM', 'TF', 'VA', 'YT'] },
  { code: 'FJD', numeric: '242', decimals: 2, name: 'Fiji Dollar', symbol: '$', countries: ['FJ'] },
  { code: 'FKP', numeric: '238', decimals: 2, name: 'Falkland Islands Pound', symbol: '£', countries: ['FK'] },
  { code: 'GBP', numeric: '826', decimals: 2, name: 'Pound Sterling', symbol: '£', countries: ['GB', 'GG', 'GS', 'IM', 'JE', 'VG'] },
  { code: 'GEL', numeric: '981', decimals: 2, name: 'Lari', symbol: '₾', countries: ['GE'] },
  { code: 'GHS', numeric: '936', decimals: 2, name: 'Ghana Cedi', symbol: '₵', countries: ['GH'] },
  { code: 'GIP', numeric: '292', decimals: 2, name: 'Gibraltar Pound', symbol: '£', countries: ['GI'] },
  { code: 'GMD', numeric: '270', decimals: 2, name: 'Dalasi', symbol: 'D', countries: ['GM'] },
  { code: 'GNF', numeric: '324', decimals: 0, name: 'Guinean Franc', symbol: 'Fr', countries: ['GN'] },
  { code: 'GTQ', numeric: '320', decimals: 2, name: 'Quetzal', symbol: 'Q', countries: ['GT'] },
  { code: 'GYD', numeric: '328', decimals: 2, name: 'Guyana Dollar', symbol: '$', countries: ['GY'] },
  { code: 'HKD', numeric: '344', decimals: 2, name: 'Hong Kong Dollar', symbol: '$', countries: ['HK'] },
  { code: 'HNL', numeric: '340', decimals: 2, name: 'Lempira', symbol: 'L', countries: ['HN'] },
  { code: 'HTG', numeric: '332', decimals: 2, name: 'Gourde', symbol: 'G', countries: ['HT'] },
  { code: 'HUF', numeric: '348', decimals: 2, name: 'Forint', symbol: 'Ft', countries: ['HU'] },
  { code: 'IDR', numeric: '360', decimals: 2, name: 'Rupiah', symbol: 'Rp', countries: ['ID'] },
  { code: 'ILS', numeric: '376', decimals: 2, name: 'New Israeli Sheqel', symbol: '₪', countries: ['IL', 'PS'] },
  { code: 'INR', numeric: '356', decimals: 2, name: 'Indian Rupee', symbol: '₹', countries: ['IN', 'BT'] },
  { code: 'IQD', numeric: '368', decimals: 3, name: 'Iraqi Dinar', symbol: 'ع.د', countries: ['IQ'] },
  { code: 'IRR', numeric: '364', decimals: 2, name: 'Iranian Rial', symbol: '﷼', countries: ['IR'] },
  { code: 'ISK', numeric: '352', decimals: 0, name: 'Iceland Krona', symbol: 'kr', countries: ['IS'] },
  { code: 'JMD', numeric: '388', decimals: 2, name: 'Jamaican Dollar', symbol: '$', countries: ['JM'] },
  { code: 'JOD', numeric: '400', decimals: 3, name: 'Jordanian Dinar', symbol: 'د.ا', countries: ['JO'] },
  { code: 'JPY', numeric: '392', decimals: 0, name: 'Yen', symbol: '¥', countries: ['JP'] },
  { code: 'KES', numeric: '404', decimals: 2, name: 'Kenyan Shilling', symbol: 'Sh', countries: ['KE'] },
  { code: 'KGS', numeric: '417', decimals: 2, name: 'Som', symbol: 'с', countries: ['KG'] },
  { code: 'KHR', numeric: '116', decimals: 2, name: 'Riel', symbol: '៛', countries: ['KH'] },
  { code: 'KMF', numeric: '174', decimals: 0, name: 'Comorian Franc', symbol: 'Fr', countries: ['KM'] },
  { code: 'KPW', numeric: '408', decimals: 2, name: 'North Korean Won', symbol: '₩', countries: ['KP'] },
  { code: 'KRW', numeric: '410', decimals: 0, name: 'Won', symbol: '₩', countries: ['KR'] },
  { code: 'KWD', numeric: '414', decimals: 3, name: 'Kuwaiti Dinar', symbol: 'د.ك', countries: ['KW'] },
  { code: 'KYD', numeric: '136', decimals: 2, name: 'Cayman Islands Dollar', symbol: '$', countries: ['KY'] },
  { code: 'KZT', numeric: '398', decimals: 2, name: 'Tenge', symbol: '₸', countries: ['KZ'] },
  { code: 'LAK', numeric: '418', decimals: 2, name: 'Lao Kip', symbol: '₭', countries: ['LA'] },
  { code: 'LBP', numeric: '422', decimals: 2, name: 'Lebanese Pound', symbol: 'ل.ل', countries: ['LB'] },
  { code: 'LKR', numeric: '144', decimals: 2, name: 'Sri Lanka Rupee', symbol: 'Rs', countries: ['LK'] },
  { code: 'LRD', numeric: '430', decimals: 2, name: 'Liberian Dollar', symbol: '$', countries: ['LR'] },
  { code: 'LSL', numeric: '426', decimals: 2, name: 'Loti', symbol: 'L', countries: ['LS'] },
  { code: 'LYD', numeric: '434', decimals: 3, name: 'Libyan Dinar', symbol: 'ل.د', countries: ['LY'] },
  { code: 'MAD', numeric: '504', decimals: 2, name: 'Moroccan Dirham', symbol: 'د.م.', countries: ['MA', 'EH'] },
  { code: 'MDL', numeric: '498', decimals: 2, name: 'Moldovan Leu', symbol: 'L', countries: ['MD'] },
  { code: 'MGA', numeric: '969', decimals: 2, name: 'Malagasy Ariary', symbol: 'Ar', countries: ['MG'] },
  { code: 'MKD', numeric: '807', decimals: 2, name: 'Denar', symbol: 'ден', countries: ['MK'] },
  { code: 'MMK', numeric: '104', decimals: 2, name: 'Kyat', symbol: 'Ks', countries: ['MM'] },
  { code: 'MNT', numeric: '496', decimals: 2, name: 'Tugrik', symbol: '₮', countries: ['MN'] },
  { code: 'MOP', numeric: '446', decimals: 2, name: 'Pataca', symbol: 'MOP$', countries: ['MO'] },
  { code: 'MRU', numeric: '929', decimals: 2, name: 'Ouguiya', symbol: 'UM', countries: ['MR'] },
  { code: 'MUR', numeric: '480', decimals: 2, name: 'Mauritius Rupee', symbol: '₨', countries: ['MU'] },
  { code: 'MVR', numeric: '462', decimals: 2, name: 'Rufiyaa', symbol: '.ރ', countries: ['MV'] },
  { code: 'MWK', numeric: '454', decimals: 2, name: 'Malawi Kwacha', symbol: 'MK', countries: ['MW'] },
  { code: 'MXN', numeric: '484', decimals: 2, name: 'Mexican Peso', symbol: '$', countries: ['MX'] },
  { code: 'MXV', numeric: '979', decimals: 2, name: 'Mexican Unidad de Inversion (funds code)', countries: ['MX'], special: true },
  { code: 'MYR', numeric: '458', decimals: 2, name: 'Malaysian Ringgit', symbol: 'RM', countries: ['MY'] },
  { code: 'MZN', numeric: '943', decimals: 2, name: 'Mozambique Metical', symbol: 'MT', countries: ['MZ'] },
  { code: 'NAD', numeric: '516', decimals: 2, name: 'Namibia Dollar', symbol: '$', countries: ['NA'] },
  { code: 'NGN', numeric: '566', decimals: 2, name: 'Naira', symbol: '₦', countries: ['NG'] },
  { code: 'NIO', numeric: '558', decimals: 2, name: 'Cordoba Oro', symbol: 'C$', countries: ['NI'] },
  { code: 'NOK', numeric: '578', decimals: 2, name: 'Norwegian Krone', symbol: 'kr', countries: ['NO', 'BV', 'SJ'] },
  { code: 'NPR', numeric: '524', decimals: 2, name: 'Nepalese Rupee', symbol: '₨', countries: ['NP'] },
  { code: 'NZD', numeric: '554', decimals: 2, name: 'New Zealand Dollar', symbol: '$', countries: ['NZ', 'CK', 'NU', 'PN', 'TK'] },
  { code: 'OMR', numeric: '512', decimals: 3, name: 'Rial Omani', symbol: 'ر.ع.', countries: ['OM'] },
  { code: 'PAB', numeric: '590', decimals: 2, name: 'Balboa', symbol: 'B/.', countries: ['PA'] },
  { code: 'PEN', numeric: '604', decimals: 2, name: 'Sol', symbol: 'S/', countries: ['PE'] },
  { code: 'PGK', numeric: '598', decimals: 2, name: 'Kina', symbol: 'K', countries: ['PG'] },
  { code: 'PHP', numeric: '608', decimals: 2, name: 'Philippine Peso', symbol: '₱', countries: ['PH'] },
  { code: 'PKR', numeric: '586', decimals: 2, name: 'Pakistan Rupee', symbol: '₨', countries: ['PK'] },
  { code: 'PLN', numeric: '985', decimals: 2, name: 'Zloty', symbol: 'zł', countries: ['PL'] },
  { code: 'PYG', numeric: '600', decimals: 0, name: 'Guarani', symbol: '₲', countries: ['PY'] },
  { code: 'QAR', numeric: '634', decimals: 2, name: 'Qatari Rial', symbol: 'ر.ق', countries: ['QA'] },
  { code: 'RON', numeric: '946', decimals: 2, name: 'Romanian Leu', symbol: 'lei', countries: ['RO'] },
  { code: 'RSD', numeric: '941', decimals: 2, name: 'Serbian Dinar', symbol: 'дин.', countries: ['RS'] },
  { code: 'RUB', numeric: '643', decimals: 2, name: 'Russian Ruble', symbol: '₽', countries: ['RU'] },
  { code: 'RWF', numeric: '646', decimals: 0, name: 'Rwanda Franc', symbol: 'Fr', countries: ['RW'] },
  { code: 'SAR', numeric: '682', decimals: 2, name: 'Saudi Riyal', symbol: 'ر.س', countries: ['SA'] },
  { code: 'SBD', numeric: '090', decimals: 2, name: 'Solomon Islands Dollar', symbol: '$', countries: ['SB'] },
  { code: 'SCR', numeric: '690', decimals: 2, name: 'Seychelles Rupee', symbol: '₨', countries: ['SC'] },
  { code: 'SDG', numeric: '938', decimals: 2, name: 'Sudanese Pound', symbol: 'ج.س', countries: ['SD'] },
  { code: 'SEK', numeric: '752', decimals: 2, name: 'Swedish Krona', symbol: 'kr', countries: ['SE'] },
  { code: 'SGD', numeric: '702', decimals: 2, name: 'Singapore Dollar', symbol: '$', countries: ['SG'] },
  { code: 'SHP', numeric: '654', decimals: 2, name: 'Saint Helena Pound', symbol: '£', countries: ['SH'] },
  { code: 'SLE', numeric: '925', decimals: 2, name: 'Leone', symbol: 'Le', countries: ['SL'] },
  { code: 'SOS', numeric: '706', decimals: 2, name: 'Somali Shilling', symbol: 'Sh', countries: ['SO'] },
  { code: 'SRD', numeric: '968', decimals: 2, name: 'Surinam Dollar', symbol: '$', countries: ['SR'] },
  { code: 'SSP', numeric: '728', decimals: 2, name: 'South Sudanese Pound', symbol: '£', countries: ['SS'] },
  { code: 'STN', numeric: '930', decimals: 2, name: 'Dobra', symbol: 'Db', countries: ['ST'] },
  { code: 'SVC', numeric: '222', decimals: 2, name: 'El Salvador Colon', symbol: '₡', countries: ['SV'] },
  { code: 'SYP', numeric: '760', decimals: 2, name: 'Syrian Pound', symbol: '£', countries: ['SY'] },
  { code: 'SZL', numeric: '748', decimals: 2, name: 'Lilangeni', symbol: 'E', countries: ['SZ'] },
  { code: 'THB', numeric: '764', decimals: 2, name: 'Baht', symbol: '฿', countries: ['TH'] },
  { code: 'TJS', numeric: '972', decimals: 2, name: 'Somoni', symbol: 'ЅМ', countries: ['TJ'] },
  { code: 'TMT', numeric: '934', decimals: 2, name: 'Turkmenistan New Manat', symbol: 'm', countries: ['TM'] },
  { code: 'TND', numeric: '788', decimals: 3, name: 'Tunisian Dinar', symbol: 'د.ت', countries: ['TN'] },
  { code: 'TOP', numeric: '776', decimals: 2, name: 'Pa’anga', symbol: 'T$', countries: ['TO'] },
  { code: 'TRY', numeric: '949', decimals: 2, name: 'Turkish Lira', symbol: '₺', countries: ['TR'] },
  { code: 'TTD', numeric: '780', decimals: 2, name: 'Trinidad and Tobago Dollar', symbol: '$', countries: ['TT'] },
  { code: 'TWD', numeric: '901', decimals: 2, name: 'New Taiwan Dollar', symbol: '$', countries: ['TW'] },
  { code: 'TZS', numeric: '834', decimals: 2, name: 'Tanzanian Shilling', symbol: 'Sh', countries: ['TZ'] },
  { code: 'UAH', numeric: '980', decimals: 2, name: 'Hryvnia', symbol: '₴', countries: ['UA'] },
  { code: 'UGX', numeric: '800', decimals: 0, name: 'Uganda Shilling', symbol: 'Sh', countries: ['UG'] },
  { code: 'USD', numeric: '840', decimals: 2, name: 'US Dollar', symbol: '$', countries: ['US', 'AS', 'BQ', 'EC', 'FM', 'GU', 'HT', 'IO', 'MH', 'MP', 'PA', 'PR', 'PW', 'SV', 'TC', 'TL', 'UM', 'VG', 'VI', 'ZW'] },
  { code: 'USN', numeric: '997', decimals: 2, name: 'US Dollar (next day, funds code)', countries: ['US'], special: true },
  { code: 'UYI', numeric: '940', decimals: 0, name: 'Unidad Previsional (funds code)', countries: ['UY'], special: true },
  { code: 'UYU', numeric: '858', decimals: 2, name: 'Peso Uruguayo', symbol: '$U', countries: ['UY'] },
  { code: 'UYW', numeric: '927', decimals: 4, name: 'Unidad Previsional (funds code)', countries: ['UY'], special: true },
  { code: 'UZS', numeric: '860', decimals: 2, name: 'Uzbekistan Sum', symbol: "so'm", countries: ['UZ'] },
  { code: 'VED', numeric: '926', decimals: 2, name: 'Bolívar Soberano (digital)', symbol: 'Bs.', countries: ['VE'] },
  { code: 'VES', numeric: '928', decimals: 2, name: 'Bolivar Soberano', symbol: 'Bs.', countries: ['VE'] },
  { code: 'VND', numeric: '704', decimals: 0, name: 'Dong', symbol: '₫', countries: ['VN'] },
  { code: 'VUV', numeric: '548', decimals: 0, name: 'Vatu', symbol: 'Vt', countries: ['VU'] },
  { code: 'WST', numeric: '882', decimals: 2, name: 'Tala', symbol: 'WS$', countries: ['WS'] },
  { code: 'XAF', numeric: '950', decimals: 0, name: 'CFA Franc BEAC', symbol: 'Fr', countries: ['CF', 'CG', 'CM', 'GA', 'GQ', 'TD'] },
  { code: 'XAG', numeric: '961', decimals: -1, name: 'Silver (one troy ounce)', special: true, countries: [] },
  { code: 'XAU', numeric: '959', decimals: -1, name: 'Gold (one troy ounce)', special: true, countries: [] },
  { code: 'XBA', numeric: '955', decimals: -1, name: 'Bond Markets Unit European Composite Unit (EURCO)', special: true, countries: [] },
  { code: 'XBB', numeric: '956', decimals: -1, name: 'Bond Markets Unit European Monetary Unit (E.M.U.-6)', special: true, countries: [] },
  { code: 'XBC', numeric: '957', decimals: -1, name: 'Bond Markets Unit European Unit of Account 9 (E.U.A.-9)', special: true, countries: [] },
  { code: 'XBD', numeric: '958', decimals: -1, name: 'Bond Markets Unit European Unit of Account 17 (E.U.A.-17)', special: true, countries: [] },
  { code: 'XCD', numeric: '951', decimals: 2, name: 'East Caribbean Dollar', symbol: '$', countries: ['AG', 'AI', 'DM', 'GD', 'KN', 'LC', 'MS', 'VC'] },
  { code: 'XDR', numeric: '960', decimals: -1, name: 'SDR (Special Drawing Right)', special: true, countries: [] },
  { code: 'XOF', numeric: '952', decimals: 0, name: 'CFA Franc BCEAO', symbol: '₣', countries: ['BF', 'BJ', 'CI', 'GW', 'ML', 'NE', 'SN', 'TG'] },
  { code: 'XPD', numeric: '964', decimals: -1, name: 'Palladium (one troy ounce)', special: true, countries: [] },
  { code: 'XPF', numeric: '953', decimals: 0, name: 'CFP Franc', symbol: '₣', countries: ['NC', 'PF', 'WF'] },
  { code: 'XPT', numeric: '962', decimals: -1, name: 'Platinum (one troy ounce)', special: true, countries: [] },
  { code: 'XSU', numeric: '994', decimals: -1, name: 'Sucre (ALBA-TCP unit of account)', special: true, countries: [] },
  { code: 'XTS', numeric: '963', decimals: -1, name: 'Code reserved for testing', special: true, countries: [] },
  { code: 'XUA', numeric: '965', decimals: -1, name: 'ADB Unit of Account', special: true, countries: [] },
  { code: 'XXX', numeric: '999', decimals: -1, name: 'No currency', special: true, countries: [] },
  { code: 'YER', numeric: '886', decimals: 2, name: 'Yemeni Rial', symbol: '﷼', countries: ['YE'] },
  { code: 'ZAR', numeric: '710', decimals: 2, name: 'Rand', symbol: 'R', countries: ['ZA', 'LS', 'NA'] },
  { code: 'ZMW', numeric: '967', decimals: 2, name: 'Zambian Kwacha', symbol: 'K', countries: ['ZM'] },
  { code: 'ZWG', numeric: '924', decimals: 2, name: 'Zimbabwe Gold', symbol: 'ZiG', countries: ['ZW'] },
];

export const CURRENCY_COUNT = CURRENCIES.length;

// Fast lookup by alpha-3 code.
export const CURRENCY_BY_CODE: Record<string, CurrencyInfo> = Object.fromEntries(
  CURRENCIES.map((c) => [c.code, c])
);

export function isValidCurrency(code: string): boolean {
  return !!CURRENCY_BY_CODE[(code || '').toUpperCase()];
}

// Symbol fallback for codes without a common symbol (metals, funds codes...).
export function currencySymbol(code: string): string {
  return CURRENCY_BY_CODE[(code || '').toUpperCase()]?.symbol || code.toUpperCase();
}

// Minor-unit exponent for a currency. Falls back to 2 for unknown codes and
// for special/unit-of-account codes whose `decimals` is -1 (not applicable),
// so amounts always render with a sane precision instead of collapsing.
export function currencyDecimals(code: string): number {
  const d = CURRENCY_BY_CODE[(code || '').toUpperCase()]?.decimals;
  return d == null || d < 0 ? 2 : d;
}

// Format a raw amount using the currency's own minor-unit precision
// (JPY → 0, KWD → 3, USD → 2). Used by every money display so global
// currencies are neither over- nor under-rounded.
export function formatAmount(amount: number | string, code: string): string {
  return Number(amount || 0).toFixed(currencyDecimals(code));
}
