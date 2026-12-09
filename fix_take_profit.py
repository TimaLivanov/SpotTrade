#!/usr/bin/env python3
"""
Скрипт для установки take-profit для позиций, у которых его нет
"""

import sqlite3
import os

def fix_take_profit():
    # Путь к файлу базы данных
    db_path = "data.db"
    
    if not os.path.exists(db_path):
        print(f"Ошибка: файл базы данных {db_path} не найден")
        return
    
    # Подключаемся к базе данных
    conn = sqlite3.connect(db_path)
    cursor = conn.cursor()
    
    try:
        print("Проверка позиций без take-profit...")
        
        # Получаем позиции без take-profit
        cursor.execute("""
            SELECT id, symbol, amount, avg_price, stop_loss, take_profit
            FROM positions 
            WHERE status = 'open' AND amount > 0 AND take_profit IS NULL
        """)
        
        positions = cursor.fetchall()
        
        if not positions:
            print("✅ Все позиции уже имеют take-profit!")
            return
        
        print(f"Найдено позиций без take-profit: {len(positions)}")
        
        # Обновляем каждую позицию
        updated_count = 0
        for pos in positions:
            pos_id, symbol, amount, avg_price, stop_loss, take_profit = pos
            
            # Рассчитываем take-profit (3:1 Risk/Reward)
            risk = avg_price - stop_loss
            target = avg_price + risk * 3
            
            print(f"Обработка {symbol}: TP = {target:.2f} (риск: {risk:.2f})")
            
            # Обновляем позицию
            cursor.execute("""
                UPDATE positions 
                SET take_profit = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
            """, (target, pos_id))
            
            updated_count += 1
        
        # Сохраняем изменения
        conn.commit()
        
        print(f"✅ Успешно установлено take-profit для {updated_count} позиций!")
        
        # Проверка результата
        cursor.execute("""
            SELECT COUNT(*) 
            FROM positions 
            WHERE status = 'open' AND amount > 0 AND take_profit IS NOT NULL
        """)
        
        total_with_tp = cursor.fetchone()[0]
        print(f"Всего открытых позиций с take-profit: {total_with_tp}")
        
    except Exception as e:
        print(f"Ошибка: {e}")
        conn.rollback()
    finally:
        conn.close()

if __name__ == "__main__":
    fix_take_profit()