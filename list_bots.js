// Скрипт для просмотра всех ботов и их стратегий
export default {
  async fetch(request, env, ctx) {
    try {
      // Получаем всех ботов
      const botsResult = await env.DB.prepare(
        "SELECT id, name, strategy_id, is_active, created_at, updated_at FROM bots ORDER BY id"
      ).all();
      
      console.log("🤖 Список всех ботов:");
      console.log(`Найдено ботов: ${botsResult.results.length}`);
      
      if (botsResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "В базе данных нет ботов"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      const results = [];
      
      for (const bot of botsResult.results) {
        // Получаем стратегию для бота
        let strategy = null;
        if (bot.strategy_id) {
          const strategyResult = await env.DB.prepare(
            "SELECT id, name, kind, description FROM strategies WHERE id = ?"
          ).bind(bot.strategy_id).first();
          
          if (strategyResult) {
            strategy = {
              id: strategyResult.id,
              name: strategyResult.name,
              kind: strategyResult.kind,
              description: strategyResult.description
            };
          }
        }
        
        console.log(`\n🤖 Бот ID: ${bot.id}`);
        console.log(`  Название: ${bot.name}`);
        console.log(`  Стратегия: ${strategy ? strategy.name : 'Нет'}`);
        console.log(`  Тип стратегии: ${strategy ? strategy.kind : 'Нет'}`);
        console.log(`  Активен: ${bot.is_active ? 'Да' : 'Нет'}`);
        console.log(`  Создан: ${new Date(bot.created_at).toLocaleString()}`);
        console.log(`  Обновлен: ${new Date(bot.updated_at).toLocaleString()}`);
        
        results.push({
          id: bot.id,
          name: bot.name,
          strategy_id: bot.strategy_id,
          strategy: strategy,
          is_active: bot.is_active,
          created_at: bot.created_at,
          updated_at: bot.updated_at
        });
      }
      
      // Определяем, какие боты используют утвержденные стратегии
      const classicBots = results.filter(b => b.strategy && b.strategy.kind === 'classic');
      const adaptiveBots = results.filter(b => b.strategy && b.strategy.kind === 'adaptive');
      
      console.log('\n🎯 Боты с утвержденными стратегиями:');
      if (classicBots.length > 0) {
        console.log('  Classic/Основная стратегия:');
        classicBots.forEach(bot => {
          console.log(`    - ${bot.name} (ID: ${bot.id})`);
        });
      }
      if (adaptiveBots.length > 0) {
        console.log('  Adaptive/Экспериментальная стратегия:');
        adaptiveBots.forEach(bot => {
          console.log(`    - ${bot.name} (ID: ${bot.id})`);
        });
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Список ботов получен",
        total_bots: botsResult.results.length,
        classic_bots: classicBots,
        adaptive_bots: adaptiveBots,
        all_bots: results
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