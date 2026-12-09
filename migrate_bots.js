// Скрипт для переноса ботов с неутвержденных стратегий на утвержденные
export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🔄 Перенос ботов на утвержденные стратегии...");
      
      // Получаем все стратегии
      const strategiesResult = await env.DB.prepare(
        "SELECT id, name, kind, description, is_active FROM strategies ORDER BY id"
      ).all();
      
      if (strategiesResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "В базе данных нет стратегий"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      // Определяем, какие стратегии являются утвержденными
      const classicStrategy = strategiesResult.results.find(s => 
        s.name.includes('Classic') || 
        s.name.includes('Основная') || 
        s.name.includes('Classic') ||
        (s.kind === 'classic' && s.is_active)
      );
      
      const adaptiveStrategy = strategiesResult.results.find(s => 
        s.name.includes('Adaptive') || 
        s.name.includes('Экспериментальная') || 
        s.name.includes('Adaptive') ||
        (s.kind === 'adaptive' && s.is_active)
      );
      
      console.log('\n🎯 Утвержденные стратегии:');
      if (classicStrategy) {
        console.log(`  ✅ Classic/Основная: ${classicStrategy.name} (ID: ${classicStrategy.id})`);
      } else {
        console.log(`  ❌ Classic/Основная стратегия не найдена`);
      }
      
      if (adaptiveStrategy) {
        console.log(`  ✅ Adaptive/Экспериментальная: ${adaptiveStrategy.name} (ID: ${adaptiveStrategy.id})`);
      } else {
        console.log(`  ❌ Adaptive/Экспериментальная стратегия не найдена`);
      }
      
      // Если нет обеих утвержденных стратегий, создаем их
      if (!classicStrategy) {
        console.log('\n🔧 Создание Classic/Основной стратегии...');
        const classicResult = await env.DB.prepare(
          `INSERT INTO strategies (name, kind, description, params, is_active) 
           VALUES (?, ?, ?, ?, ?) RETURNING *`
        ).bind(
          "Classic/Основная стратегия",
          "classic",
          "Основная классическая стратегия с фильтром по биткоину",
          JSON.stringify({
            indicators: {
              ema: { enabled: true, fast: 12, slow: 26 },
              rsi: { enabled: true, period: 14, overbought: 70, oversold: 30 },
              macd: { enabled: true, fast: 12, slow: 26, signal: 9 },
              bollinger: { enabled: false },
              atr: { enabled: true, period: 14, slMult: 2.0, tpMult: 2.5 }
            },
            exit: {
              stopLossPct: 2,
              takeProfitPct: 4,
              doubleExit: {
                enabled: true,
                partialExitRatio: 0.6,
                trailingStop: 2.0,
                adaptiveTarget: {
                  enabled: true,
                  useTechnicalAnalysis: true
                }
              }
            },
            kind: "classic"
          }),
          1
        ).first();
        
        classicStrategy = classicResult;
        console.log(`  ✅ Создана: ${classicStrategy.name} (ID: ${classicStrategy.id})`);
      }
      
      if (!adaptiveStrategy) {
        console.log('\n🔧 Создание Adaptive/Экспериментальной стратегии...');
        const adaptiveResult = await env.DB.prepare(
          `INSERT INTO strategies (name, kind, description, params, is_active) 
           VALUES (?, ?, ?, ?, ?) RETURNING *`
        ).bind(
          "Adaptive/Экспериментальная стратегия",
          "adaptive",
          "Экспериментальная стратегия с отключенным фильтром по биткоину",
          JSON.stringify({
            indicators: {
              adaptive: {
                enabled: true,
                lookback: 14,
                entryThreshold: 0,
                btcGate: false, // Отключенный фильтр по биткоину
                rsDays: 0,
                rsMin: 0,
                regimeDays: 0,
                regimeBullPct: 10,
                regimeBearPct: -10
              },
              ema: { enabled: true, fast: 12, slow: 26 },
              rsi: { enabled: true, period: 14, overbought: 70, oversold: 30 },
              macd: { enabled: true, fast: 12, slow: 26, signal: 9 },
              bollinger: { enabled: false },
              atr: { enabled: true, period: 14, slMult: 2.0, tpMult: 2.5 }
            },
            exit: {
              stopLossPct: 2,
              takeProfitPct: 4,
              doubleExit: {
                enabled: true,
                partialExitRatio: 0.6,
                trailingStop: 2.0,
                adaptiveTarget: {
                  enabled: true,
                  useTechnicalAnalysis: true
                }
              }
            },
            kind: "adaptive"
          }),
          1
        ).first();
        
        adaptiveStrategy = adaptiveResult;
        console.log(`  ✅ Создана: ${adaptiveStrategy.name} (ID: ${adaptiveStrategy.id})`);
      }
      
      // Получаем всех ботов
      const botsResult = await env.DB.prepare(
        "SELECT id, name, strategy_id, is_active FROM bots ORDER BY id"
      ).all();
      
      console.log(`\n🤖 Найдено ботов: ${botsResult.results.length}`);
      
      // Группируем боты по их текущим стратегиям
      const botsByStrategy = {};
      const botsToMigrate = [];
      
      for (const bot of botsResult.results) {
        if (!botsByStrategy[bot.strategy_id]) {
          botsByStrategy[bot.strategy_id] = [];
        }
        botsByStrategy[bot.strategy_id].push(bot);
        
        // Проверяем, нужно ли переносить бота
        const currentStrategy = strategiesResult.results.find(s => s.id === bot.strategy_id);
        if (currentStrategy && 
            !currentStrategy.name.includes('Classic') && 
            !currentStrategy.name.includes('Основная') &&
            !currentStrategy.name.includes('Adaptive') && 
            !currentStrategy.name.includes('Экспериментальная')) {
          botsToMigrate.push(bot);
        }
      }
      
      console.log('\n📊 Распределение ботов по стратегиям:');
      for (const [strategyId, bots] of Object.entries(botsByStrategy)) {
        const strategy = strategiesResult.results.find(s => s.id == strategyId);
        const strategyName = strategy ? strategy.name : 'Неизвестная стратегия';
        console.log(`  Стратегия ${strategyName} (ID: ${strategyId}): ${bots.length} ботов`);
      }
      
      console.log(`\n🔄 Ботов для переноса: ${botsToMigrate.length}`);
      
      // Переносим боты на утвержденные стратегии
      const migrationResults = [];
      
      for (const bot of botsToMigrate) {
        const currentStrategy = strategiesResult.results.find(s => s.id === bot.strategy_id);
        
        // Определяем, на какую стратегию переносить
        let targetStrategyId;
        if (currentStrategy && currentStrategy.kind === 'adaptive') {
          // Если текущая стратегия adaptive, переносим на экспериментальную
          targetStrategyId = adaptiveStrategy.id;
        } else {
          // Во всех остальных случаях - на классическую
          targetStrategyId = classicStrategy.id;
        }
        
        console.log(`\n🤖 Перенос бота ${bot.name} (ID: ${bot.id})`);
        console.log(`  Текущая стратегия: ${currentStrategy ? currentStrategy.name : 'Неизвестная'}`);
        console.log(`  Целевая стратегия: ${targetStrategyId === classicStrategy.id ? classicStrategy.name : adaptiveStrategy.name}`);
        
        // Обновляем стратегию для бота
        await env.DB.prepare(
          "UPDATE bots SET strategy_id = ? WHERE id = ?"
        ).bind(targetStrategyId, bot.id).run();
        
        migrationResults.push({
          bot_id: bot.id,
          bot_name: bot.name,
          from_strategy: currentStrategy ? currentStrategy.name : 'Неизвестная',
          to_strategy: targetStrategyId === classicStrategy.id ? classicStrategy.name : adaptiveStrategy.name
        });
        
        console.log(`  ✅ Перенос завершен`);
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Перенос ботов завершен",
        total_bots: botsResult.results.length,
        migrated_bots: botsToMigrate.length,
        classic_strategy: classicStrategy,
        adaptive_strategy: adaptiveStrategy,
        migration_results: migrationResults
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