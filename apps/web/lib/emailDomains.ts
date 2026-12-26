// Mail providers whose domain says nothing about the user's company.
export const WEBMAIL: ReadonlySet<string> = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com",
  "yahoo.co.uk", "hotmail.co.uk", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "pm.me",
  "gmx.com", "gmx.de", "gmx.net", "web.de", "mail.com", "zoho.com", "fastmail.com", "hey.com", "tutanota.com", "tuta.com",
  "yandex.com", "yandex.ru", "mail.ru", "qq.com", "163.com", "126.com", "naver.com", "duck.com", "privaterelay.appleid.com",
]);

// The middle part of domains such as example.co.uk and example.com.au.
export const SECOND_LEVEL: ReadonlySet<string> = new Set(["co", "com", "net", "org", "ac", "gov", "edu", "ltd", "or", "ne"]);
