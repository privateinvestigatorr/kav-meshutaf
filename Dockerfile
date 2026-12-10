FROM python:3.13-slim-bookworm
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
RUN apt-get update && apt-get install -y --no-install-recommends libmagic1 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home inbox \
    && install -d -o inbox -g inbox -m 700 /data
COPY requirements.txt ./
RUN python -m pip install --no-cache-dir -r requirements.txt
COPY app.py accounts.py db.py inbox.py whatsapp.py schema.sql ./
COPY public ./public
USER inbox
EXPOSE 3000
CMD ["python", "app.py"]
