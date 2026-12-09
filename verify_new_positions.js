// Скрипт для проверки, что новые позиции будут использовать новую систему тейк-профита
export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🔍 Проверка системы для новых позиций...");
      
      // Проверяем, что в worker/exits.ts используется новая функция
      const exitsFile = await env.ASSETS.get("worker/exits.ts");
      if (exitsFile) {
        const exitsContent = await exitsFile.text();
        
        // Проверяем, что импортируется calculateTechnicalTarget
        if (exitsContent.includes("import { calculateTechnicalTarget } from \"./enhanced_exits\"")) {
          console.log("✅ В worker/exits.ts импортируется calculateTechnicalTarget");
        } else {
          console.log("❌ В worker/exits.ts не найден импорт calculateTechnicalTarget");
        }
        
        // Проверяем, что protectiveLevels использует env параметр
        if (exitsContent.includes("env?: Env")) {
          console.log("✅ Функция protectiveLevels принимает параметр env");
        } else {
          console.log("❌ Функция protectiveLevels не принимает параметр env");
        }
        
        // Проверяем, что вызывается calculateTechnicalTarget
        if (exitsContent.includes("await calculateTechnicalTarget(")) {
          console.log("✅ В worker/exits.ts вызывается calculateTechnicalTarget");
        } else {
          console.log("❌ В worker/exits.ts не вызывается calculateTechnicalTarget");
        }
      }
      
      // Проверяем, что в worker/strategy.ts используется обновленная функция
      const strategyFile = await env.ASSETS.get("worker/strategy.ts");
      if (strategyFile) {
        const strategyContent = await strategyFile.text();
        
        // Проверяем, что protectiveLevels вызывается с env параметром
        if (strategyContent.includes("protectiveLevels(candles, config, price, {}, env)")) {
          console.log("✅ В worker/strategy.ts protectiveLevels вызывается с env параметром");
        } else {
          console.log("❌ В worker/strategy.ts protectiveLevels не вызывается с env параметром");
        }
      }
      
      // Проверяем, что в worker/execution.ts используется обновленная функция
      const executionFile = await env.ASSETS.get("worker/execution.ts");
      if (executionFile) {
        const executionContent = await executionFile.text();
        
        // Проверяем, что protectiveLevels вызывается с env параметром
        if (executionContent.includes("protectiveLevels([], config, price, {}, env)")) {
          console.log("✅ В worker/execution.ts protectiveLevels вызывается с env параметром");
        } else {
          console.log("❌ В worker/execution.ts protectiveLevels не вызывается с env параметром");
        }
      }
      
      // Получаем все активные боты и их стратегии
      const botsResult = await env.DB.prepare(
        "SELECT b.id, b.name, b.strategy_id, s.name as strategy_name, s.kind as strategy_kind FROM bots b LEFT JOIN strategies s ON b.strategy_id = s.id WHERE b.is_active = 1 ORDER BY b.id"
      ).all();
      
      console.log(`\n🤖 Найдено активных ботов: ${botsResult.results.length}`);
      
      const classicBots = [];
      const adaptiveBots = [];
      
      for (const bot of botsResult.results) {
        console.log(`\n🤖 Бот: ${bot.name}`);
        console.log(`  Стратегия: ${bot.strategy_name} (тип: ${bot.strategy_kind})`);
        
        if (bot.strategy_kind === 'classic') {
          classicBots.push(bot);
          console.log(`  🎯 Классическая стратегия - будет использовать новую систему тейк-профита`);
        } else if (bot.strategy_kind === 'adaptive') {
          adaptiveBots.push(bot);
          console.log(`  🚀 Экспериментальная стратегия - будет использовать новую систему тейк-профита`);
        } else {
          console.log(`  ❌ Неизвестный тип стратегии`);
        }
      }
      
      console.log(`\n📊 Итог:`);
      console.log(`  - Классических ботов: ${classicBots.length}`);
      console.log(`  - Экспериментальных ботов: ${adaptiveBots.length}`);
      console.log(`  - Всего активных ботов: ${botsResult.results.length}`);
      
      // Проверяем, что у всех ботов есть стратегии
      const botsWithoutStrategy = botsResult.results.filter(b => !b.strategy_id);
      if (botsWithoutStrategy.length > 0) {
        console.log(`\n⚠️  Боты без стратегий:`);
        botsWithoutStrategy.forEach(bot => {
          console.log(`  - ${bot.name} (ID: ${bot.id})`);
        });
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Проверка системы завершена",
        file_checks: {
          exits_ts: exitsFile ? "Файл найден" : "Файл не найден",
          strategy_ts: strategyFile ? "Файл найден" : "Файл не найден",
          execution_ts: executionFile ? "Файл найден" : "Файл не найден"
        },
        bots: {
          total: botsResult.results.length,
          classic: classicBots.length,
          adaptive: adaptiveBots.length,
          without_strategy: botsWithoutStrategy.length
        },
        classic_bots: classicBots,
        adaptive_bots: adaptiveBots,
        bots_without_strategy: botsWithoutStrategy
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
      
    } catch (error) {
      console.error("Ошибка:", error);
      return new Response(JSON.stringify({
        success: false,
        error: error.message
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }
};