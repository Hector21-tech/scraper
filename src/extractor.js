import * as cheerio from 'cheerio';
import { config } from './config.js';
import fs from 'fs/promises';
import slugify from 'slugify';
import { Logger } from './utils/logger.js';

export class ContentExtractor {
  constructor() {
    this.extractedData = {
      locations: [],
      menus: [],
      hours: [],
      contact: [],
      faqs: [],
      content: []
    };
    this.logger = new Logger('Extractor');
  }

  extractTextFromHtml(html) {
    const $ = cheerio.load(html);

    // Ta bort script, style och andra element som inte innehåller användbar text
    $('script, style, nav, footer, header, .nav, .header, .footer').remove();

    return {
      title: $('title').text().trim(),
      h1: $('h1').first().text().trim(),
      h2s: $('h2').map((i, el) => $(el).text().trim()).get(),
      h3s: $('h3').map((i, el) => $(el).text().trim()).get(),
      mainText: $('main').text() || $('body').text() || $.text(),
      menuItems: $('.menu-item, .dish, .food-item, .meny-item').map((i, el) => ({
        title: $(el).find('h3, h4, .title, .name').first().text().trim(),
        description: $(el).find('p, .description, .desc').first().text().trim(),
        price: this.extractPrice($(el).text())
      })).get().filter(item => item.title),
      prices: this.extractAllPrices($),
      links: $('a[href]').map((i, el) => ({
        text: $(el).text().trim(),
        href: $(el).attr('href')
      })).get().filter(link => link.text && link.href)
    };
  }

  extractPrice(text) {
    // Matcha pris i svenska kronor: "125 kr", "125:-", "125 SEK"
    const priceMatch = text.match(/(\d+)\s*(?:kr|:-|SEK|sek)/i);
    return priceMatch ? parseInt(priceMatch[1]) : null;
  }

  extractAllPrices($) {
    const priceTexts = [];
    $('*').each((i, el) => {
      const text = $(el).text();
      const priceMatch = text.match(/(\d+)\s*(?:kr|:-|SEK|sek)/gi);
      if (priceMatch) {
        priceTexts.push(...priceMatch);
      }
    });
    return [...new Set(priceTexts)]; // Unique values
  }

  extractHours(text) {
    const hoursPattern = /(?:måndag|tisdag|onsdag|torsdag|fredag|lördag|söndag|mån|tis|ons|tor|fre|lör|sön)[\s\-:]*(\d{1,2}[\.:]\d{2}[\s\-]+\d{1,2}[\.:]\d{2})/gi;
    const matches = text.match(hoursPattern);

    if (!matches) return null;

    const hours = {};
    const dayMapping = {
      'måndag': 'mon', 'mån': 'mon',
      'tisdag': 'tue', 'tis': 'tue',
      'onsdag': 'wed', 'ons': 'wed',
      'torsdag': 'thu', 'tor': 'thu',
      'fredag': 'fri', 'fre': 'fri',
      'lördag': 'sat', 'lör': 'sat',
      'söndag': 'sun', 'sön': 'sun'
    };

    matches.forEach(match => {
      const lowerMatch = match.toLowerCase();
      for (const [swedish, english] of Object.entries(dayMapping)) {
        if (lowerMatch.includes(swedish)) {
          const timeMatch = match.match(/(\d{1,2}[\.:]\d{2}[\s\-]+\d{1,2}[\.:]\d{2})/);
          if (timeMatch) {
            hours[english] = timeMatch[1].replace(/[\s\-]+/, '-').replace(/\./g, ':');
          }
          break;
        }
      }
    });

    return Object.keys(hours).length > 0 ? hours : null;
  }

  extractContact(text) {
    const contact = {};

    // Telefonnummer
    const phoneMatch = text.match(/(?:tel|telefon)[:\s]*([0-9\s\-\+\(\)]{8,})/i);
    if (phoneMatch) {
      contact.phone = phoneMatch[1].trim();
    }

    // Email
    const emailMatch = text.match(/([a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
    if (emailMatch) {
      contact.email = emailMatch[1];
    }

    // Adress (enkel matching)
    const addressMatch = text.match(/([A-ZÅÄÖ][a-zåäö\s]+\s+\d+[a-zA-Z]?,?\s*\d{3}\s*\d{2}\s+[A-ZÅÄÖ][a-zåäö]+)/);
    if (addressMatch) {
      contact.address = addressMatch[1].trim();
    }

    return Object.keys(contact).length > 0 ? contact : null;
  }

  extractAllergens(text) {
    const allergens = [];
    const allergenMap = {
      'gluten': ['gluten', 'vete', 'råg', 'korn', 'havre'],
      'laktos': ['laktos', 'mjölk', 'grädde', 'ost', 'smör'],
      'ägg': ['ägg'],
      'nötter': ['nötter', 'mandel', 'valnöt', 'hasselnöt'],
      'jordnötter': ['jordnöt'],
      'soja': ['soja'],
      'fisk': ['fisk'],
      'skaldjur': ['skaldjur', 'kräfta', 'räka', 'hummer', 'krabba']
    };

    const lowerText = text.toLowerCase();

    Object.entries(allergenMap).forEach(([allergen, keywords]) => {
      if (keywords.some(keyword => lowerText.includes(keyword))) {
        allergens.push(allergen);
      }
    });

    return allergens;
  }

  categorizeContent(pageData) {
    const { url, text } = pageData;
    const lowerUrl = url.toLowerCase();
    const lowerText = text.mainText.toLowerCase();

    // Kategorisera baserat på URL och innehåll
    if (lowerUrl.includes('meny') || lowerUrl.includes('menu') ||
        config.menuKeywords.some(keyword => lowerText.includes(keyword))) {
      return 'menu';
    }

    if (lowerUrl.includes('kontakt') || lowerUrl.includes('contact') ||
        config.contactKeywords.some(keyword => lowerText.includes(keyword))) {
      return 'contact';
    }

    if (lowerUrl.includes('öppet') || lowerUrl.includes('hours') ||
        config.hoursKeywords.some(keyword => lowerText.includes(keyword))) {
      return 'hours';
    }

    if (lowerUrl.includes('om') || lowerUrl.includes('about')) {
      return 'about';
    }

    if (lowerUrl.includes('boka') || lowerUrl.includes('book')) {
      return 'booking';
    }

    return 'general';
  }

  async extractFromCrawledData() {
    console.log('🔍 Extraherar innehåll från crawlad data...');

    try {
      const rawData = await fs.readFile(config.rawPagesFile, 'utf-8');
      const crawledPages = JSON.parse(rawData);

      for (const page of crawledPages) {
        if (page.error || !page.html) {
          console.log(`⚠️ Hoppar över ${page.url}: ${page.error || 'Ingen HTML'}`);
          continue;
        }

        console.log(`📄 Extraherar: ${page.url}`);

        const textData = this.extractTextFromHtml(page.html);
        const category = this.categorizeContent({ url: page.url, text: textData });

        const extractedContent = {
          url: page.url,
          category,
          title: textData.title,
          h1: textData.h1,
          headings: [...textData.h2s, ...textData.h3s],
          mainText: textData.mainText,
          menuItems: textData.menuItems,
          prices: textData.prices,
          hours: this.extractHours(textData.mainText),
          contact: this.extractContact(textData.mainText),
          allergens: this.extractAllergens(textData.mainText),
          links: textData.links,
          extractedAt: new Date().toISOString()
        };

        this.extractedData.content.push(extractedContent);

        // Kategorisera innehåll
        if (category === 'menu' && textData.menuItems.length > 0) {
          this.extractedData.menus.push({
            source: page.url,
            items: textData.menuItems,
            extractedAt: new Date().toISOString()
          });
        }

        if (extractedContent.hours) {
          this.extractedData.hours.push({
            source: page.url,
            hours: extractedContent.hours,
            extractedAt: new Date().toISOString()
          });
        }

        if (extractedContent.contact) {
          this.extractedData.contact.push({
            source: page.url,
            contact: extractedContent.contact,
            extractedAt: new Date().toISOString()
          });
        }
      }

      // Spara extraherat innehåll
      await fs.writeFile(
        config.extractedContentFile,
        JSON.stringify(this.extractedData, null, 2),
        'utf-8'
      );

      console.log(`✅ Extraktion klar! Data sparad i ${config.extractedContentFile}`);
      console.log(`📊 Statistik: ${this.extractedData.content.length} sidor, ${this.extractedData.menus.length} menyer, ${this.extractedData.hours.length} öppettider`);

      return this.extractedData;

    } catch (error) {
      console.error('❌ Fel vid extraktion:', error.message);
      throw error;
    }
  }

  async getExtractedData() {
    try {
      const data = await fs.readFile(config.extractedContentFile, 'utf-8');
      return JSON.parse(data);
    } catch (error) {
      console.log('⚠️ Ingen extraherad data hittades');
      return null;
    }
  }
}