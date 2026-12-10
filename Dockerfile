# סביבת Python 3.13 להרצת השרת עם תלויות Linux מינימליות.
FROM python:3.13-slim-bookworm
WORKDIR /app
# כותבים לוגים מיד וחוסכים יצירת קובצי מטמון של Python בקונטיינר.
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
# מתקינים תמיכה בזיהוי קבצים ויוצרים משתמש ותיקייה לשמירת החיבור.
RUN apt-get update && apt-get install -y --no-install-recommends libmagic1 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home inbox \
    && install -d -o inbox -g inbox -m 700 /data
# מתקינים את התלויות לפני העתקת הקוד, כדי להשתמש במטמון כשהן לא השתנו.
COPY requirements.txt ./
RUN python -m pip install --no-cache-dir -r requirements.txt
COPY app.py accounts.py db.py inbox.py whatsapp.py schema.sql ./
COPY public ./public
# השרת רץ כמשתמש רגיל. Compose מחבר אליו את הפורט ואת נפח החיבור.
USER inbox
EXPOSE 3000
CMD ["python", "app.py"]
