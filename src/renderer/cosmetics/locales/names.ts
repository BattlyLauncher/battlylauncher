import type { SupportedLanguage } from '../../../shared/languages';
import { cosmeticLanguage } from './copy';

// The store and purchase history share these labels, even if the catalog is unavailable.
const columns = [
  'es',
  'en',
  'de',
  'fr',
  'it',
  'pt',
  'ru',
  'ja',
  'zh',
  'ar',
  'pl',
  'tr',
  'ko',
  'nl',
  'uk',
] as const satisfies readonly SupportedLanguage[];
type Row<T extends readonly string[]> = { [K in keyof T]: string };

// prettier-ignore
const names = new Map<string, Row<typeof columns>>([
  // Hats
  ['cap', ['Gorra', 'Cap', 'Baseballkappe', 'Casquette', 'Cappellino', 'Boné', 'Кепка', 'キャップ', '棒球帽', 'قبعة بيسبول', 'Czapka z daszkiem', 'Şapka', '야구 모자', 'Pet', 'Кепка']],
  ['crown', ['Corona', 'Crown', 'Krone', 'Couronne', 'Corona', 'Coroa', 'Корона', '王冠', '王冠', 'تاج', 'Korona', 'Taç', '왕관', 'Kroon', 'Корона']],
  ['beanie', ['Gorro', 'Beanie', 'Strickmütze', 'Bonnet', 'Berretto', 'Gorro', 'Вязаная шапка', 'ニット帽', '毛线帽', 'قبعة صوفية', 'Czapka zimowa', 'Bere', '비니', 'Muts', 'В’язана шапка']],
  ['sprout', ['Brote', 'Sprout', 'Keimling', 'Jeune pousse', 'Germoglio', 'Broto', 'Росток', '新芽', '嫩芽', 'برعم', 'Kiełek', 'Filiz', '새싹', 'Spruitje', 'Паросток']],
  ['cat', ['Orejas de gato', 'Cat ears', 'Katzenohren', 'Oreilles de chat', 'Orecchie da gatto', 'Orelhas de gato', 'Кошачьи ушки', '猫耳', '猫耳', 'أذنا قطة', 'Kocie uszy', 'Kedi kulakları', '고양이 귀', 'Kattenoren', 'Котячі вушка']],
  ['bunny', ['Orejas de conejo', 'Bunny ears', 'Hasenohren', 'Oreilles de lapin', 'Orecchie da coniglio', 'Orelhas de coelho', 'Заячьи ушки', 'うさ耳', '兔耳', 'أذنا أرنب', 'Królicze uszy', 'Tavşan kulakları', '토끼 귀', 'Konijnenoren', 'Заячі вушка']],
  ['wizard', ['Hechizo', 'Spell', 'Zauberspruch', 'Sortilège', 'Incantesimo', 'Feitiço', 'Заклинание', '魔法', '魔咒', 'تعويذة', 'Zaklęcie', 'Büyü', '마법', 'Spreuk', 'Закляття']],
  ['tophat', ['Chistera', 'Top hat', 'Zylinder', 'Haut-de-forme', 'Cilindro', 'Cartola', 'Цилиндр', 'シルクハット', '高顶礼帽', 'قبعة عالية', 'Cylinder', 'Silindir şapka', '실크 모자', 'Hoge hoed', 'Циліндр']],
  ['samurai', ['Shogun', 'Shogun', 'Shogun', 'Shogun', 'Shogun', 'Shogun', 'Сёгун', '将軍', '将军', 'شوغون', 'Siogun', 'Şogun', '쇼군', 'Shogun', 'Сьоґун']],
  ['propeller', ['Hélice', 'Propeller', 'Propeller', 'Hélice', 'Elica', 'Hélice', 'Пропеллер', 'プロペラ', '螺旋桨', 'مروحة', 'Śmigło', 'Pervane', '프로펠러', 'Propeller', 'Пропелер']],
  ['horns', ['Cuernos', 'Horns', 'Hörner', 'Cornes', 'Corna', 'Chifres', 'Рога', 'ツノ', '犄角', 'قرون', 'Rogi', 'Boynuzlar', '뿔', 'Hoorns', 'Роги']],
  ['halo', ['Aureola', 'Halo', 'Heiligenschein', 'Auréole', 'Aureola', 'Auréola', 'Нимб', '天使の輪', '光环', 'هالة', 'Aureola', 'Hale', '천사의 고리', 'Stralenkrans', 'Німб']],

  // Face
  ['shades', ['Gafas de sol', 'Sunglasses', 'Sonnenbrille', 'Lunettes de soleil', 'Occhiali da sole', 'Óculos de sol', 'Солнцезащитные очки', 'サングラス', '墨镜', 'نظارة شمسية', 'Okulary słoneczne', 'Güneş gözlüğü', '선글라스', 'Zonnebril', 'Сонцезахисні окуляри']],
  ['visor', ['Visor', 'Visor', 'Visier', 'Visière', 'Visore', 'Visor', 'Визор', 'バイザー', '护目镜', 'نظارة واقية', 'Wizjer', 'Vizör', '바이저', 'Vizier', 'Візор']],
  ['hearts', ['Corazón', 'Heart', 'Herz', 'Cœur', 'Cuore', 'Coração', 'Сердце', 'ハート', '爱心', 'قلب', 'Serce', 'Kalp', '하트', 'Hart', 'Серце']],
  ['monocle', ['Monóculo', 'Monocle', 'Monokel', 'Monocle', 'Monocolo', 'Monóculo', 'Монокль', 'モノクル', '单片眼镜', 'نظارة أحادية', 'Monokl', 'Tek gözlük', '외알 안경', 'Monocle', 'Монокль']],
  ['pilot', ['Piloto', 'Pilot', 'Pilot', 'Pilote', 'Pilota', 'Piloto', 'Пилот', 'パイロット', '飞行员', 'طيّار', 'Pilot', 'Pilot', '조종사', 'Piloot', 'Пілот']],
  ['ninja', ['Ninja', 'Ninja', 'Ninja', 'Ninja', 'Ninja', 'Ninja', 'Ниндзя', '忍者', '忍者', 'نينجا', 'Ninja', 'Ninja', '닌자', 'Ninja', 'Ніндзя']],
  ['headphones', ['Auriculares', 'Headphones', 'Kopfhörer', 'Casque audio', 'Cuffie', 'Fones de ouvido', 'Наушники', 'ヘッドホン', '头戴耳机', 'سماعات رأس', 'Słuchawki', 'Kulaklık', '헤드폰', 'Koptelefoon', 'Навушники']],
  ['moustache', ['Bigote', 'Moustache', 'Schnurrbart', 'Moustache', 'Baffi', 'Bigode', 'Усы', '口ひげ', '八字胡', 'شارب', 'Wąsy', 'Bıyık', '콧수염', 'Snor', 'Вуса']],

  // Back
  ['hiker', ['Mochila', 'Backpack', 'Rucksack', 'Sac à dos', 'Zaino', 'Mochila', 'Рюкзак', 'リュック', '背包', 'حقيبة ظهر', 'Plecak', 'Sırt çantası', '배낭', 'Rugzak', 'Рюкзак']],
  ['satchel', ['Cartera', 'Satchel', 'Umhängetasche', 'Sacoche', 'Tracolla', 'Bolsa a tiracolo', 'Сумка через плечо', 'ショルダーバッグ', '斜挎包', 'حقيبة كتف', 'Torba na ramię', 'Omuz çantası', '어깨 가방', 'Schoudertas', 'Сумка через плече']],
  ['jetpack', ['Propulsor', 'Jetpack', 'Jetpack', 'Jetpack', 'Jetpack', 'Mochila a jato', 'Реактивный ранец', 'ジェットパック', '喷气背包', 'حقيبة نفاثة', 'Plecak odrzutowy', 'Jet sırt çantası', '제트팩', 'Jetpack', 'Реактивний ранець']],
  ['quiver', ['Carcaj', 'Quiver', 'Köcher', 'Carquois', 'Faretra', 'Aljava', 'Колчан', '矢筒', '箭袋', 'جعبة سهام', 'Kołczan', 'Sadak', '화살통', 'Pijlkoker', 'Сагайдак']],
  ['blade', ['Espada', 'Sword', 'Schwert', 'Épée', 'Spada', 'Espada', 'Меч', '剣', '剑', 'سيف', 'Miecz', 'Kılıç', '검', 'Zwaard', 'Меч']],
  ['shield', ['Escudo', 'Shield', 'Schild', 'Bouclier', 'Scudo', 'Escudo', 'Щит', '盾', '盾牌', 'ترس', 'Tarcza', 'Kalkan', '방패', 'Schild', 'Щит']],
  ['turtle', ['Caparazón de tortuga', 'Turtle shell', 'Schildkrötenpanzer', 'Carapace de tortue', 'Guscio di tartaruga', 'Casco de tartaruga', 'Черепаший панцирь', 'カメの甲羅', '龟壳', 'صدفة سلحفاة', 'Skorupa żółwia', 'Kaplumbağa kabuğu', '거북 등딱지', 'Schildpadschild', 'Черепашачий панцир']],
  ['gift', ['Regalo', 'Gift', 'Geschenk', 'Cadeau', 'Regalo', 'Presente', 'Подарок', 'プレゼント', '礼物', 'هدية', 'Prezent', 'Hediye', '선물', 'Cadeau', 'Подарунок']],
  ['tank', ['Bombona de oxígeno', 'Oxygen tank', 'Sauerstoffflasche', 'Bouteille d’oxygène', 'Bombola di ossigeno', 'Cilindro de oxigênio', 'Кислородный баллон', '酸素ボンベ', '氧气瓶', 'أسطوانة أكسجين', 'Butla tlenowa', 'Oksijen tüpü', '산소통', 'Zuurstoffles', 'Кисневий балон']],
  ['radio', ['Radio', 'Radio', 'Funkgerät', 'Radio', 'Radio', 'Rádio', 'Рация', '無線機', '对讲机', 'جهاز لاسلكي', 'Krótkofalówka', 'Telsiz', '무전기', 'Portofoon', 'Рація']],

  // Wings
  ['aurora', ['Aurora', 'Aurora', 'Polarlicht', 'Aurore boréale', 'Aurora', 'Aurora', 'Северное сияние', 'オーロラ', '极光', 'الشفق القطبي', 'Zorza polarna', 'Kutup ışıkları', '오로라', 'Noorderlicht', 'Північне сяйво']],
  ['angel', ['Celeste', 'Celestial', 'Himmlisch', 'Céleste', 'Celeste', 'Celestial', 'Небесные', '天空', '天界', 'سماوية', 'Niebiańskie', 'Göksel', '천상의 날개', 'Hemels', 'Небесні крила']],
  ['ember', ['Llama', 'Flame', 'Flamme', 'Flamme', 'Fiamma', 'Chama', 'Пламя', '炎', '烈焰', 'لهب', 'Płomień', 'Alev', '불꽃', 'Vlam', 'Полум’я']],
  ['bat', ['Murciélago', 'Bat', 'Fledermaus', 'Chauve-souris', 'Pipistrello', 'Morcego', 'Летучая мышь', 'コウモリ', '蝙蝠', 'خفاش', 'Nietoperz', 'Yarasa', '박쥐', 'Vleermuis', 'Кажан']],
  ['prism', ['Prisma', 'Prism', 'Prisma', 'Prisme', 'Prisma', 'Prisma', 'Призма', 'プリズム', '棱镜', 'منشور', 'Pryzmat', 'Prizma', '프리즘', 'Prisma', 'Призма']],
  ['frost', ['Glaciar', 'Glacier', 'Gletscher', 'Glacier', 'Ghiacciaio', 'Geleira', 'Ледник', '氷河', '冰川', 'نهر جليدي', 'Lodowiec', 'Buzul', '빙하', 'Gletsjer', 'Льодовик']],
  ['raven', ['Cuervo', 'Raven', 'Rabe', 'Corbeau', 'Corvo', 'Corvo', 'Ворон', 'カラス', '渡鸦', 'غراب', 'Kruk', 'Kuzgun', '까마귀', 'Raaf', 'Крук']],
  ['butterfly', ['Mariposa', 'Butterfly', 'Schmetterling', 'Papillon', 'Farfalla', 'Borboleta', 'Бабочка', '蝶', '蝴蝶', 'فراشة', 'Motyl', 'Kelebek', '나비', 'Vlinder', 'Метелик']],
  ['dragon', ['Alas de dragón', 'Dragon wings', 'Drachenflügel', 'Ailes de dragon', 'Ali di drago', 'Asas de dragão', 'Крылья дракона', 'ドラゴンの翼', '龙翼', 'أجنحة تنين', 'Smocze skrzydła', 'Ejderha kanatları', '용의 날개', 'Drakenvleugels', 'Крила дракона']],
  ['bee', ['Alas de abeja', 'Bee wings', 'Bienenflügel', 'Ailes d’abeille', 'Ali d’ape', 'Asas de abelha', 'Крылья пчелы', 'ハチの羽', '蜜蜂翅膀', 'أجنحة نحلة', 'Skrzydła pszczoły', 'Arı kanatları', '벌 날개', 'Bijenvleugels', 'Крила бджоли']],

  // Auras
  ['orbit', ['Órbita', 'Orbit', 'Umlaufbahn', 'Orbite', 'Orbita', 'Órbita', 'Орбита', '軌道', '轨道', 'مدار', 'Orbita', 'Yörünge', '궤도', 'Baan', 'Орбіта']],
  ['stars', ['Estrellas', 'Stars', 'Sterne', 'Étoiles', 'Stelle', 'Estrelas', 'Звёзды', '星々', '繁星', 'نجوم', 'Gwiazdy', 'Yıldızlar', '별', 'Sterren', 'Зірки']],
  ['rain', ['Lluvia', 'Rain', 'Regen', 'Pluie', 'Pioggia', 'Chuva', 'Дождь', '雨', '雨', 'مطر', 'Deszcz', 'Yağmur', '비', 'Regen', 'Дощ']],
  ['ashes', ['Ceniza', 'Ash', 'Asche', 'Cendre', 'Cenere', 'Cinzas', 'Пепел', '灰', '灰烬', 'رماد', 'Popiół', 'Kül', '재', 'As', 'Попіл']],
  ['fireflies', ['Luciérnagas', 'Fireflies', 'Glühwürmchen', 'Lucioles', 'Lucciole', 'Vaga-lumes', 'Светлячки', 'ホタル', '萤火虫', 'يراعات', 'Świetliki', 'Ateş böcekleri', '반딧불이', 'Vuurvliegjes', 'Світлячки']],
  ['mist', ['Niebla', 'Mist', 'Nebel', 'Brume', 'Nebbia', 'Névoa', 'Туман', '霧', '薄雾', 'ضباب', 'Mgła', 'Sis', '안개', 'Mist', 'Туман']],
  ['blossom', ['Pétalos', 'Petals', 'Blütenblätter', 'Pétales', 'Petali', 'Pétalas', 'Лепестки', '花びら', '花瓣', 'بتلات', 'Płatki', 'Çiçek yaprakları', '꽃잎', 'Bloemblaadjes', 'Пелюстки']],
  ['void', ['Vacío', 'Void', 'Leere', 'Vide', 'Vuoto', 'Vazio', 'Пустота', '奈落', '虚空', 'الفراغ', 'Pustka', 'Boşluk', '공허', 'Leegte', 'Порожнеча']],
  ['bubbles', ['Burbujas', 'Bubbles', 'Blasen', 'Bulles', 'Bolle', 'Bolhas', 'Пузырьки', '泡', '气泡', 'فقاعات', 'Bańki', 'Baloncuklar', '비눗방울', 'Bellen', 'Бульбашки']],
  ['embers', ['Ascuas', 'Embers', 'Glut', 'Braises', 'Braci', 'Brasas', 'Угли', '残り火', '余烬', 'جمر', 'Żar', 'Köz', '불씨', 'Gloeiende kooltjes', 'Жарини']],
]);

export function cosmeticName(id: string, fallback: string, lang: string): string {
  const language = cosmeticLanguage(lang);
  const column = columns.findIndex((code) => code === language);
  return column < 0 ? fallback : (names.get(id)?.[column] ?? fallback);
}
