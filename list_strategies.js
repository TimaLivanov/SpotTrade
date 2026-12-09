// Скрипт для просмотра всех стратегий в базе данных
export default {
  async fetch(request, env, ctx) {
    try {
      // Получаем все стратегии
      const strategiesResult = await env.DB.prepare(
        "SELECT id, name, kind, description, is_active, params, created_at, updated_at FROM strategies ORDER BY id"
      ).all();
      
      console.log("📋 Список всех стратегий:");
      console.log(`Найдено стратегий: ${strategiesResult.results.length}`);
      
      if (strategiesResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "В базе данных нет стратегий"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      const results = [];
      
      for (const strategy of strategiesResult.results) {
        console.log(`\n📊 Стратегия ID: ${strategy.id}`);
        console.log(`  Название: ${strategy.name}`);
        console.log(`  Тип: ${strategy.kind}`);
        console.log(`  Активна: ${strategy.is_active ? 'Да' : 'Нет'}`);
        console.log(`  Описание: ${strategy.description}`);
        console.log(`  Параметры: ${strategy.params}`);
        console.log(`  Создана: ${new Date(strategy.created_at).toLocaleString()}`);
        console.log(`  Обновлена: ${new Date(strategy.updated_at).toLocaleString()}`);
        
        results.push({
          id: strategy.id,
          name: strategy.name,
          kind: strategy.kind,
          description: strategy.description,
          is_active: strategy.is_active,
          params: JSON.parse(strategy.params || '{}'),
          created_at: strategy.created_at,
          updated_at: strategy.updated_at
        });
      }
      
      // Определяем, какие стратегии являются утвержденными
      const classicStrategy = results.find(s => s.name.includes('Classic') || s.name.includes('Основная'));
      const adaptiveStrategy = results.find(s => s.name.includes('Adaptive') || s.name.includes('Экспериментальная'));
      
      console.log('\n🎯 Утвержденные стратегии:');
      if (classicStrategy) {
        console.log(`  1. Classic/Основная: ${classicStrategy.name} (ID: ${classicStrategy.id})`);
      }
      if (adaptiveStrategy) {
        console.log(`  2. Adaptive/Экспериментальная: ${adaptiveStrategy.name} (ID: ${adaptiveStrategy.id})`);
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Список стратегий получен",
        total_strategies: strategiesResult.results.length,
        classic_strategy: classicStrategy,
        adaptive_strategy: adaptiveStrategy,
        all_strategies: results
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