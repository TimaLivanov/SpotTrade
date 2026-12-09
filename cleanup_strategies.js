// Скрипт для очистки стратегий - оставляем только две утвержденные
export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🧹 Очистка стратегий...");
      
      // Получаем все стратегии
      const strategiesResult = await env.DB.prepare(
        "SELECT id, name, kind, description, is_active FROM strategies ORDER BY id"
      ).all();
      
      console.log(`Найдено стратегий: ${strategiesResult.results.length}`);
      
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
      
      // Собираем ID стратегий для удаления
      const strategyIdsToDelete = [];
      const strategiesToDelete = [];
      
      for (const strategy of strategiesResult.results) {
        // Пропускаем утвержденные стратегии
        if ((classicStrategy && strategy.id === classicStrategy.id) ||
            (adaptiveStrategy && strategy.id === adaptiveStrategy.id)) {
          continue;
        }
        
        strategyIdsToDelete.push(strategy.id);
        strategiesToDelete.push({
          id: strategy.id,
          name: strategy.name,
          kind: strategy.kind
        });
      }
      
      console.log(`\n🗑️  Будут удалены стратегии (${strategyIdsToDelete.length}):`);
      strategiesToDelete.forEach(s => {
        console.log(`  - ${s.name} (ID: ${s.id}, тип: ${s.kind})`);
      });
      
      // Проверяем, используют ли какие-то боты стратегии, которые мы хотим удалить
      if (strategyIdsToDelete.length > 0) {
        const botsUsingStrategies = await env.DB.prepare(
          "SELECT id, name, strategy_id FROM bots WHERE strategy_id IN (" + strategyIdsToDelete.join(',') + ")"
        ).all();
        
        if (botsUsingStrategies.results.length > 0) {
          console.log('\n⚠️  Предупреждение: следующие боты используют стратегии, которые будут удалены:');
          botsUsingStrategies.results.forEach(bot => {
            console.log(`  - Бот ${bot.name} (ID: ${bot.id}) использует стратегию ID: ${bot.strategy_id}`);
          });
          
          return new Response(JSON.stringify({
            success: false,
            error: "Некоторые боты используют стратегии, которые будут удалены. Сначала перенесите эти боты на утвержденные стратегии.",
            bots_using_strategies: botsUsingStrategies.results
          }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' }
          });
        }
      }
      
      // Удаляем стратегии
      if (strategyIdsToDelete.length > 0) {
        await env.DB.prepare(
          "DELETE FROM strategies WHERE id IN (" + strategyIdsToDelete.join(',') + ")"
        ).run();
        
        console.log(`\n✅ Удалено ${strategyIdsToDelete.length} стратегий`);
      }
      
      // Получаем обновленный список стратегий
      const updatedStrategiesResult = await env.DB.prepare(
        "SELECT id, name, kind, description, is_active FROM strategies ORDER BY id"
      ).all();
      
      return new Response(JSON.stringify({
        success: true,
        message: "Очистка стратегий завершена",
        original_count: strategiesResult.results.length,
        deleted_count: strategyIdsToDelete.length,
        remaining_strategies: updatedStrategiesResult.results.length,
        classic_strategy: classicStrategy,
        adaptive_strategy: adaptiveStrategy,
        remaining_strategies_list: updatedStrategiesResult.results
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