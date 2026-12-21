"""Public MP district directory. Hospital identity only, never provider quotes."""
from app.mp_districts import infer_district_from_text

# District, Hindi district, district administration source, bilingual facilities + optional aliases
DIRECTORY = [
    ["Bhopal","भोपाल","https://bhopal.nic.in/en/public-utility-category/hospitals/",[["All India Institute of Medical Sciences ,Bhopal","एम्स भोपाल","aiims"],["Bhopal Memorial Hospital & Research Centre","भोपाल मेमोरियल अस्पताल एवं अनुसंधान केंद्र"],["Government Jai Prakash District Hospital","शासकीय जयप्रकाश जिला चिकित्सालय","jp 1250"]]],
    ["Agar Malwa","आगर-मालवा","https://agarmalwa.nic.in/en/public-utility-category/hospitals/",[["Government Hospital AGAR MALWA","शासकीय अस्पताल आगर मालवा"]]],
    ["Alirajpur","अलीराजपुर","https://alirajpur.nic.in/en/public-utility-category/hospitals/",[["Govt.Hospital Alirajpur","शासकीय अस्पताल अलीराजपुर"]]],
    ["Anuppur","अनूपपुर","https://anuppur.nic.in/en/public-utility-category/hospitals/",[["District Hospital Anuppur","जिला अस्पताल अनूपपुर"]]],
    ["Ashoknagar","अशोकनगर","https://ashoknagar.nic.in/en/public-utility/district-hospital/",[["District Hospital","जिला अस्पताल अशोकनगर"]]],
    ["Balaghat","बालाघाट","https://balaghat.nic.in/en/public-utility-category/hospitals/",[["District Government Hospital Balaghat","जिला अस्पताल बालाघाट"]]],
    ["Barwani","बड़वानी","https://barwani.nic.in/en/public-utility-category/hospitals/",[["District Hospital Barwani","जिला अस्पताल बड़वानी"]]],
    ["Betul","बैतूल","https://betul.nic.in/en/public-utility-category/hospitals/",[["Community Health Center Amla","सामुदायिक स्वास्थ्य केंद्र आमला"]]],
    ["Bhind","भिंड","https://bhind.nic.in/en/public-utility-category/hospitals/",[["DISTRICT HOSPITAL BHIND","जिला अस्पताल भिंड"]]],
    ["Burhanpur","बुरहानपुर","https://burhanpur.nic.in/en/public-utility-category/hospitals/",[["Govt. District Hospital","जिला अस्पताल बुरहानपुर"]]],
    ["Chhatarpur","छतरपुर","https://chhatarpur.nic.in/en/public-utility-category/hospitals/",[["District Hospital Chhatarpur","जिला अस्पताल छतरपुर"]]],
    ["Chhindwara","छिंदवाड़ा","https://chhindwara.nic.in/en/public-utility-category/hospitals/",[["Govt. District Hospital","जिला अस्पताल छिंदवाड़ा"]]],
    ["Damoh","दमोह","https://damoh.nic.in/en/public-utility-category/hospitals/",[["District Ayurveda Hospital, Damoh","जिला आयुर्वेद अस्पताल दमोह"]]],
    ["Datia","दतिया","https://datia.nic.in/en/public-utility-category/hospitals/",[["District Hospital Datia","जिला अस्पताल दतिया"]]],
    ["Dewas","देवास","https://dewas.nic.in/en/public-utility-category/hospitals/",[["District Hospital, Dewas","जिला अस्पताल देवास"]]],
    ["Dhar","धार","https://dhar.nic.in/en/public-utility-category/hospitals/",[["Civil Hospital Kukshi, District Dhar","सिविल अस्पताल कुक्षी"]]],
    ["Dindori","डिंडोरी","https://dindori.nic.in/en/public-utility-category/hospitals/",[["District Hospital","जिला अस्पताल डिंडोरी"]]],
    ["Guna","गुना","https://guna.nic.in/en/public-utility-category/hospitals/",[["Ashirwad Hospital Guna","आशीर्वाद अस्पताल गुना"]]],
    ["Gwalior","ग्वालियर","https://gwalior.nic.in/en/public-utility-category/hospitals/",[["District Hospital","जिला अस्पताल"],["Jaya Arogya Hospital","जयारोग्य अस्पताल"]]],
    ["Harda","हरदा","https://harda.nic.in/en/public-utility-category/hospitals/",[["Government Civil Hospital Harda","शासकीय सिविल अस्पताल हरदा"]]],
    ["Indore","इंदौर","https://indore.nic.in/en/public-utility-category/government-hospitals/",[["District Hospital, Indore","जिला अस्पताल इंदौर"],["Govt. P C Sethi Hospital, Indore","शासकीय पी सी सेठी अस्पताल"],["MY Hospital Indore","एम वाई अस्पताल"]]],
    ["Jabalpur","जबलपुर","https://jabalpur.nic.in/en/public-utility-category/hospitals/",[["Jabalpur Hospital & Research Centre","जबलपुर अस्पताल एवं अनुसंधान केंद्र"]]],
    ["Jhabua","झाबुआ","https://jhabua.nic.in/en/public-utility-category/hospitals/",[["District Hospital Jhabua","जिला अस्पताल झाबुआ"]]],
    ["Katni","कटनी","https://katni.nic.in/en/public-utility-category/hospitals/",[["Government District Hospital Katni","जिला अस्पताल कटनी"]]],
    ["Khandwa","खंडवा","https://khandwa.nic.in/en/public-utility-category/hospitals/",[["District Hospital, Khandwa","जिला अस्पताल खंडवा"]]],
    ["Khargone","खरगोन","https://khargone.nic.in/en/public-utility-category/hospitals/",[["Civil Hospital Barwah","सिविल अस्पताल बड़वाह"]]],
    ["Maihar","मैहर","https://maihar.nic.in/en/public-utility-category/hospitals/",[["Civil Hospital Maihar","सिविल अस्पताल मैहर"]]],
    ["Mandla","मंडला","https://mandla.nic.in/en/public-utility/district-hospital-mandla/",[["District Hospital Mandla","जिला अस्पताल मंडला"]]],
    ["Mandsaur","मंदसौर","https://mandsaur.nic.in/en/public-utility-category/hospitals/",[["Civil Hospital ,Mandsaur","सिविल अस्पताल मंदसौर"]]],
    ["Mauganj","मऊगंज","https://mauganj.nic.in/en/public-utility-category/hospitals/",[["Community Health Centre Mauganj","सामुदायिक स्वास्थ्य केंद्र मऊगंज"]]],
    ["Morena","मुरैना","https://morena.nic.in/en/public-utility-category/hospitals/",[["District Hospital","जिला अस्पताल मुरैना"]]],
    ["Narmadapuram","नर्मदापुरम","https://narmadapuram.nic.in/en/public-utility-category/hospitals/",[["District Hospital, Narmadapuram","जिला अस्पताल नर्मदापुरम"]]],
    ["Narsinghpur","नरसिंहपुर","https://narsinghpur.nic.in/en/public-utility-category/hospitals/",[["District Hospital, Narsinghpur","जिला अस्पताल नरसिंहपुर"]]],
    ["Neemuch","नीमच","https://neemuch.nic.in/en/public-utility-category/hospitals/",[["CHC, Aakli","सामुदायिक स्वास्थ्य केंद्र आकली"]]],
    ["Niwari","निवाड़ी","https://niwari.nic.in/en/public-utility-category/hospitals/",[["Community Health Center Niwari, District – Niwari M.P.","सामुदायिक स्वास्थ्य केंद्र निवाड़ी"]]],
    ["Pandhurna","पांढुर्णा","https://pandhurna.nic.in/en/public-utility-category/hospitals/",[["Civil Hospital Pandhurna","सिविल अस्पताल पांढुर्णा"]]],
    ["Panna","पन्ना","https://panna.nic.in/en/public-utility-category/hospitals/",[["District Hospital Panna","जिला अस्पताल पन्ना"]]],
    ["Raisen","रायसेन","https://raisen.nic.in/en/public-utility-category/hospitals/",[["Government Hospital Raisen","शासकीय अस्पताल रायसेन"]]],
    ["Rajgarh","राजगढ़","https://rajgarh.nic.in/en/public-utility-category/hospitals/",[["District Hospital Rajgarh","जिला अस्पताल राजगढ़"]]],
    ["Ratlam","रतलाम","https://ratlam.nic.in/en/public-utility-category/hospitals/",[["District Civil Hospital Ratlam","जिला सिविल अस्पताल रतलाम"]]],
    ["Rewa","रीवा","https://rewa.nic.in/en/public-utility-category/hospitals/",[["City Hospital Rewa","सिटी अस्पताल रीवा"]]],
    ["Sagar","सागर","https://sagar.nic.in/en/public-utility-category/hospitals/",[["Govt. District Hospital","जिला अस्पताल"],["Bansal Hospital Sagar","बंसल अस्पताल सागर"]]],
    ["Satna","सतना","https://satna.nic.in/en/public-utility-category/hospitals/",[["Ayushman Hospital & Research Center, Satna","आयुष्मान अस्पताल एवं अनुसंधान केंद्र सतना"]]],
    ["Sehore","सीहोर","https://sehore.nic.in/en/public-utility-category/hospitals/",[["Civil Hospital Bhairunda","सिविल अस्पताल भैरूंदा"],["Civil Hospital, Ashta","सिविल अस्पताल आष्टा"],["Civil Hospital, Bilkisganj","सिविल अस्पताल बिलकिसगंज"],["Civil Hospital, Budni","सिविल अस्पताल बुधनी","budhni"],["Civil Hospital, Ichhawar","सिविल अस्पताल इछावर","ichawar ichhavar"],["Civil Hospital, Jawar","सिविल अस्पताल जावर"],["Civil Hospital, Ladkui","सिविल अस्पताल लाड़कुई"],["Civil Hospital, Rehti","सिविल अस्पताल रेहटी"],["Civil Hospital, Sehore","सिविल अस्पताल सीहोर"],["Civil Hospital Shyampur","सिविल अस्पताल श्यामपुर"]]],
    ["Seoni","सिवनी","https://seoni.nic.in/en/public-utility-category/hospitals/",[["District Hospital Seoni","जिला अस्पताल सिवनी"]]],
    ["Shahdol","शहडोल","https://shahdol.nic.in/en/public-utility-category/hospitals/",[["District Hospital","जिला अस्पताल शहडोल"]]],
    ["Shajapur","शाजापुर","https://shajapur.nic.in/en/public-utility-category/hospitals/",[["District Hospital Shajapur","जिला अस्पताल शाजापुर"]]],
    ["Sheopur","श्योपुर","https://sheopur.nic.in/en/public-utility-category/hospitals/",[["District Hospital Sheopur","जिला अस्पताल श्योपुर"]]],
    ["Shivpuri","शिवपुरी","https://shivpuri.nic.in/en/public-utility-category/hospitals/",[["DISTRICT HOSPITAL SHIVPURI","जिला अस्पताल शिवपुरी"]]],
    ["Sidhi","सीधी","https://sidhi.nic.in/en/public-utility-category/hospitals/",[["District Hospital Sidhi","जिला अस्पताल सीधी"]]],
    ["Singrauli","सिंगरौली","https://singrauli.nic.in/en/public-utility-category/hospitals/",[["District Hospital Waidhan","जिला अस्पताल वैढ़न"]]],
    ["Tikamgarh","टीकमगढ़","https://tikamgarh.nic.in/en/public-utility-category/hospitals/",[["Rejendra Prasad District Hospital Tikamgarh","राजेंद्र प्रसाद जिला अस्पताल टीकमगढ़"]]],
    ["Ujjain","उज्जैन","https://ujjain.nic.in/en/public-utility-category/hospitals/",[["District Hospital","जिला अस्पताल उज्जैन"]]],
    ["Umaria","उमरिया","https://umaria.nic.in/en/public-utility-category/hospitals/",[["District Hospital Umaria","जिला अस्पताल उमरिया"]]],
    ["Vidisha","विदिशा","https://vidisha.nic.in/en/public-utility-category/hospitals/",[["District Civil Hospital Vidisha","जिला सिविल अस्पताल विदिशा"]]],
]
FACILITY_COUNT = sum(len(group[3]) for group in DIRECTORY)


def find_public_facilities(query, fallback=None):
    text = query.casefold()
    district = infer_district_from_text(text)
    matches = []
    for en, hi, url, items in DIRECTORY:
        for item in items:
            aliases = item[2].split() if len(item) > 2 else []
            if (any(name.casefold() in text for name in item[:2] if name not in ("District Hospital", "Govt. District Hospital"))
                    or any(a in text.split() for a in aliases)
                    or any(t in text.split() for t in item[0].lower().replace(",", " ").split()
                           if t in ("ichhawar", "budni", "kukshi", "ashta", "waidhan", "shyampur", "jawar", "rehti"))):
                matches.append([en, hi, url, [item]])
    if matches:
        return [g for g in matches if not district or g[0] == district]
    if not any(t in text for t in ("hospital", "hosptl", "hospitl", "aspatal", "aspataal", "अस्पताल", "चिकित्सालय", "health centre")):
        return []
    return [g for g in DIRECTORY if g[0] == district or (not district and text.strip() in {"hospital", "hospitals", "अस्पताल", "aspatal"} and g[0] == fallback)]
